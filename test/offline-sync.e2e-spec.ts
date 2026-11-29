import { getConnectionToken } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';
import { syncVersionsMigration } from '../src/database/migrations/004-sync-versions';
import { createTestApp, TestContext, TestUser } from './utils/test-app';

const newId = () => new Types.ObjectId().toHexString();

/** Offline-first support: client ids, versions, tombstones, change feed. */
describe('Offline sync (e2e)', () => {
  let ctx: TestContext;
  let db: Connection['db'];
  let owner: TestUser;
  let member: TestUser;
  let outsider: TestUser;
  let workspace: string;
  let project: string;

  beforeAll(async () => {
    ctx = await createTestApp();
    db = ctx.app.get<Connection>(getConnectionToken()).db;
    [owner, member, outsider] = await Promise.all([
      ctx.signUp('owner'),
      ctx.signUp('member'),
      ctx.signUp('outsider'),
    ]);
    workspace = (
      await ctx.as(owner).post('/workspaces').send({ name: 'Acme' }).expect(201)
    ).body._id;
    project = (
      await ctx
        .as(owner)
        .post(`/workspaces/${workspace}/projects`)
        .send({ name: 'Launch' })
        .expect(201)
    ).body._id;
    const inv = await ctx
      .as(owner)
      .post(`/workspaces/${workspace}/invitations`)
      .send({ email: member.email, role: 'MEMBER' })
      .expect(201);
    await ctx
      .as(member)
      .post(`/invitations/${inv.body._id}/accept`)
      .expect(201);
    await ctx
      .as(owner)
      .post(`/projects/${project}/members`)
      .send({ userId: member.id })
      .expect(201);
  });
  afterAll(() => ctx.close());

  describe('client ids make creates safe to retry', () => {
    it('returns the same task when a create is retried', async () => {
      const id = newId();
      const first = await ctx
        .as(owner)
        .post(`/projects/${project}/tasks`)
        .send({ id, title: 'Offline task' })
        .expect(201);
      expect(first.body).toMatchObject({ _id: id, version: 1 });

      // e.g. the first response was lost to a timeout
      const retry = await ctx
        .as(owner)
        .post(`/projects/${project}/tasks`)
        .send({ id, title: 'Offline task' })
        .expect(201);
      expect(retry.body._id).toBe(id);

      const count = await db
        .collection('tasks')
        .countDocuments({ _id: new Types.ObjectId(id) });
      expect(count).toBe(1);
    });

    it('survives two retries racing each other', async () => {
      const id = newId();
      const results = await Promise.all(
        [1, 2, 3].map(() =>
          ctx
            .as(owner)
            .post(`/projects/${project}/tasks`)
            .send({ id, title: 'Raced' }),
        ),
      );
      expect(results.map((r) => r.status)).toEqual([201, 201, 201]);
      expect(
        await db
          .collection('tasks')
          .countDocuments({ _id: new Types.ObjectId(id) }),
      ).toBe(1);
    });

    it("refuses an id that is someone else's record", async () => {
      const id = newId();
      await ctx
        .as(owner)
        .post(`/projects/${project}/tasks`)
        .send({ id, title: 'Mine' })
        .expect(201);
      const res = await ctx
        .as(member)
        .post(`/projects/${project}/tasks`)
        .send({ id, title: 'Theirs' })
        .expect(409);
      expect(res.body.code).toBe('ID_IN_USE');
    });

    it('rejects an id that is not an ObjectId', async () => {
      await ctx
        .as(owner)
        .post(`/projects/${project}/tasks`)
        .send({ id: 'not-an-id', title: 'x' })
        .expect(400);
    });

    it('works for notes and labels too', async () => {
      const noteId = newId();
      for (let i = 0; i < 2; i++) {
        const res = await ctx
          .as(owner)
          .post('/notes')
          .send({ id: noteId, title: 'Groceries' })
          .expect(201);
        expect(res.body._id).toBe(noteId);
      }
      await ctx
        .as(outsider)
        .post('/notes')
        .send({ id: noteId, title: 'Steal' })
        .expect(409);

      const labelId = newId();
      for (let i = 0; i < 2; i++) {
        const res = await ctx
          .as(owner)
          .post(`/workspaces/${workspace}/labels`)
          .send({ id: labelId, name: 'Offline', color: '#2563eb' })
          .expect(201);
        expect(res.body._id).toBe(labelId);
      }
      // A different id with the same name is still a name clash.
      await ctx
        .as(owner)
        .post(`/workspaces/${workspace}/labels`)
        .send({ id: newId(), name: 'offline' })
        .expect(409);
    });

    it('still creates without an id (older app versions)', async () => {
      await ctx
        .as(owner)
        .post(`/projects/${project}/tasks`)
        .send({ title: 'Classic' })
        .expect(201);
    });
  });

  describe('versions detect conflicting edits', () => {
    it('bumps the version and refuses a stale baseVersion', async () => {
      const task = (
        await ctx
          .as(owner)
          .post(`/projects/${project}/tasks`)
          .send({ title: 'Shared' })
          .expect(201)
      ).body;
      expect(task.version).toBe(1);

      // Device A (online) edits.
      const a = await ctx
        .as(owner)
        .patch(`/tasks/${task._id}`)
        .send({ title: 'From A', baseVersion: 1 })
        .expect(200);
      expect(a.body.version).toBe(2);

      // Device B was offline and still thinks it is at version 1.
      const b = await ctx
        .as(member)
        .patch(`/tasks/${task._id}`)
        .send({ status: 'DONE', baseVersion: 1 })
        .expect(409);
      expect(b.body.code).toBe('VERSION_CONFLICT');
      expect(b.body.current).toMatchObject({
        _id: task._id,
        title: 'From A',
        version: 2,
        status: 'TODO',
      });

      // After merging, B retries against the version it was shown.
      const merged = await ctx
        .as(member)
        .patch(`/tasks/${task._id}`)
        .send({ status: 'DONE', baseVersion: 2 })
        .expect(200);
      expect(merged.body).toMatchObject({
        title: 'From A',
        status: 'DONE',
        version: 3,
      });
    });

    it('accepts updates without baseVersion (last write wins, as before)', async () => {
      const task = (
        await ctx
          .as(owner)
          .post(`/projects/${project}/tasks`)
          .send({ title: 'Legacy' })
          .expect(201)
      ).body;
      await ctx
        .as(owner)
        .patch(`/tasks/${task._id}`)
        .send({ title: 'One' })
        .expect(200);
      const res = await ctx
        .as(owner)
        .patch(`/tasks/${task._id}`)
        .send({ title: 'Two' })
        .expect(200);
      expect(res.body).toMatchObject({ title: 'Two', version: 3 });
    });

    it('does not report a conflict for an edit that changes nothing', async () => {
      const task = (
        await ctx
          .as(owner)
          .post(`/projects/${project}/tasks`)
          .send({ title: 'Same' })
          .expect(201)
      ).body;
      await ctx
        .as(owner)
        .patch(`/tasks/${task._id}`)
        .send({ priority: 'HIGH' })
        .expect(200);
      // A retry of an edit that already landed.
      const res = await ctx
        .as(owner)
        .patch(`/tasks/${task._id}`)
        .send({ priority: 'HIGH', baseVersion: 1 })
        .expect(200);
      expect(res.body.version).toBe(2);
    });

    it('treats records from before migration 004 as version 1', async () => {
      const task = (
        await ctx
          .as(owner)
          .post(`/projects/${project}/tasks`)
          .send({ title: 'Old' })
          .expect(201)
      ).body;
      await db
        .collection('tasks')
        .updateOne(
          { _id: new Types.ObjectId(task._id) },
          { $unset: { version: '' } },
        );
      const res = await ctx
        .as(owner)
        .patch(`/tasks/${task._id}`)
        .send({ title: 'Upgraded', baseVersion: 1 })
        .expect(200);
      expect(res.body.title).toBe('Upgraded');
    });

    it('versions notes, labels and projects', async () => {
      const note = (
        await ctx.as(owner).post('/notes').send({ title: 'N' }).expect(201)
      ).body;
      await ctx
        .as(owner)
        .patch(`/notes/${note._id}`)
        .send({ title: 'N2', baseVersion: 1 })
        .expect(200);
      const stale = await ctx
        .as(owner)
        .patch(`/notes/${note._id}`)
        .send({ title: 'N3', baseVersion: 1 })
        .expect(409);
      expect(stale.body.current).toMatchObject({ title: 'N2', version: 2 });

      const label = (
        await ctx
          .as(owner)
          .post(`/workspaces/${workspace}/labels`)
          .send({ name: 'Versioned' })
          .expect(201)
      ).body;
      await ctx
        .as(owner)
        .patch(`/labels/${label._id}`)
        .send({ color: '#ff0000', baseVersion: 1 })
        .expect(200);
      await ctx
        .as(owner)
        .patch(`/labels/${label._id}`)
        .send({ color: '#00ff00', baseVersion: 1 })
        .expect(409);

      await ctx
        .as(owner)
        .patch(`/projects/${project}`)
        .send({ description: 'v2', baseVersion: 1 })
        .expect(200);
      const p = await ctx
        .as(owner)
        .patch(`/projects/${project}`)
        .send({ description: 'v3', baseVersion: 1 })
        .expect(409);
      expect(p.body.current).toMatchObject({ description: 'v2', version: 2 });
    });
  });

  describe('GET /sync/changes', () => {
    it('downloads everything I can see on the first call', async () => {
      const res = await ctx.as(member).get('/sync/changes').expect(200);
      expect(res.body.hasMore).toBe(false);
      expect(res.body.workspaces.map((w) => w._id)).toContain(workspace);
      expect(res.body.projectIds).toContain(project);
      expect(res.body.tasks.length).toBeGreaterThan(0);
      for (const t of res.body.tasks) {
        expect(t.deletedAt).toBeNull();
        expect(t.project).toMatchObject({ _id: project, name: 'Launch' });
      }
      // Notes are private: none of the owner's.
      expect(res.body.notes).toEqual([]);
    });

    it('never shows another workspace or private notes', async () => {
      const res = await ctx.as(outsider).get('/sync/changes').expect(200);
      expect(res.body.workspaces.map((w) => w._id)).not.toContain(workspace);
      expect(res.body.projectIds).not.toContain(project);
      expect(res.body.tasks).toEqual([]);
      expect(res.body.labels).toEqual([]);
      expect(res.body.notes.map((n) => n.title)).not.toContain('Groceries');
    });

    it('returns only changes since the cursor, deletions included', async () => {
      const first = await ctx.as(owner).get('/sync/changes').expect(200);
      // The cursor overlaps the past on purpose; step past this test's setup.
      const since = new Date(Date.now() - 1).toISOString();

      const task = (
        await ctx
          .as(owner)
          .post(`/projects/${project}/tasks`)
          .send({ title: 'Later' })
          .expect(201)
      ).body;
      const gone = (
        await ctx
          .as(owner)
          .post(`/projects/${project}/tasks`)
          .send({ title: 'Gone soon' })
          .expect(201)
      ).body;
      await ctx.as(owner).delete(`/tasks/${gone._id}`).expect(204);
      const note = (
        await ctx.as(owner).post('/notes').send({ title: 'Tmp' }).expect(201)
      ).body;
      await ctx.as(owner).delete(`/notes/${note._id}`).expect(204);
      const label = (
        await ctx
          .as(owner)
          .post(`/workspaces/${workspace}/labels`)
          .send({ name: 'Tmp label' })
          .expect(201)
      ).body;
      await ctx.as(owner).delete(`/labels/${label._id}`).expect(204);

      const res = await ctx
        .as(owner)
        .get('/sync/changes')
        .query({ since })
        .expect(200);
      const ids = res.body.tasks.map((t) => t._id);
      expect(ids).toEqual(expect.arrayContaining([task._id, gone._id]));
      expect(ids.length).toBeLessThan(first.body.tasks.length + 2);
      expect(
        res.body.tasks.find((t) => t._id === gone._id).deletedAt,
      ).not.toBeNull();
      expect(res.body.deleted.notes).toContain(note._id);
      expect(res.body.deleted.labels).toContain(label._id);

      // Another user in the workspace learns about the label, not the note.
      const theirs = await ctx
        .as(member)
        .get('/sync/changes')
        .query({ since })
        .expect(200);
      expect(theirs.body.deleted.labels).toContain(label._id);
      expect(theirs.body.deleted.notes).not.toContain(note._id);
    });

    it('pages through large change sets without losing records', async () => {
      const ws = (
        await ctx.as(outsider).post('/workspaces').send({ name: 'Big' })
      ).body._id;
      const p = (
        await ctx
          .as(outsider)
          .post(`/workspaces/${ws}/projects`)
          .send({ name: 'Many' })
          .expect(201)
      ).body._id;
      const created = new Set<string>();
      for (let i = 0; i < 7; i++) {
        created.add(
          (
            await ctx
              .as(outsider)
              .post(`/projects/${p}/tasks`)
              .send({ title: `T${i}` })
              .expect(201)
          ).body._id,
        );
      }
      // Two tasks stamped with the exact same time must not stall a page.
      await db.collection('tasks').updateMany(
        {
          _id: {
            $in: [...created].slice(2, 5).map((id) => new Types.ObjectId(id)),
          },
        },
        { $set: { updatedAt: new Date('2030-01-01T00:00:00Z') } },
      );

      const seen = new Set<string>();
      let since: string | undefined;
      for (let round = 0; round < 20; round++) {
        const res = await ctx
          .as(outsider)
          .get('/sync/changes')
          .query({ limit: 2, ...(since && { since }) })
          .expect(200);
        res.body.tasks.forEach((t) => seen.add(t._id));
        since = res.body.cursor;
        if (!res.body.hasMore) break;
      }
      for (const id of created) expect(seen).toContain(id);
    });

    it('drops a project from projectIds once I lose access', async () => {
      const ws = (
        await ctx.as(owner).post('/workspaces').send({ name: 'Leaving' })
      ).body._id;
      const p = (
        await ctx
          .as(owner)
          .post(`/workspaces/${ws}/projects`)
          .send({ name: 'Temp' })
          .expect(201)
      ).body._id;
      let res = await ctx.as(owner).get('/sync/changes').expect(200);
      expect(res.body.projectIds).toContain(p);
      await ctx.as(owner).delete(`/projects/${p}`).expect(204);
      res = await ctx.as(owner).get('/sync/changes').expect(200);
      expect(res.body.projectIds).not.toContain(p);
    });

    it('requires authentication', async () => {
      await ctx.http().get('/sync/changes').expect(401);
    });
  });

  describe('migration 004', () => {
    it('gives every older record version 1 without touching updatedAt', async () => {
      const id = new Types.ObjectId();
      const updatedAt = new Date('2025-01-01T00:00:00Z');
      await db.collection('notes').insertOne({
        _id: id,
        user: new Types.ObjectId(owner.id),
        title: 'Legacy',
        description: '',
        remindAt: null,
        reminderSentAt: null,
        createdAt: updatedAt,
        updatedAt,
      });
      await syncVersionsMigration.up(db);
      const note = await db.collection('notes').findOne({ _id: id });
      expect(note.version).toBe(1);
      expect(note.updatedAt).toEqual(updatedAt);
      // Idempotent
      await syncVersionsMigration.up(db);
      expect((await db.collection('notes').findOne({ _id: id })).version).toBe(
        1,
      );
    });
  });
});
