import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { FilterQuery, Model, PopulateOptions, Types } from 'mongoose';
import { toObjectId } from '../common/utils/query';
import { Label, LabelRecord } from '../labels/schemas/label.schema';
import { Note, NoteRecord } from '../notes/schemas/note.schema';
import { ProjectAccessService } from '../projects/project-access.service';
import { Project, ProjectRecord } from '../projects/schemas/project.schema';
import { Task, TaskRecord } from '../tasks/schemas/task.schema';
import { TASK_POPULATE } from '../tasks/tasks.service';
import { PUBLIC_USER_SELECT } from '../users/public-user';
import {
  WorkspacesService,
  WorkspaceView,
} from '../workspaces/workspaces.service';
import { SyncChangesQueryDto } from './dtos/sync.dto';
import { TombstoneEntity } from './schemas/tombstone.schema';
import { TombstonesService } from './tombstones.service';

/**
 * Writes are stamped with `updatedAt` before they commit, so a write can
 * land with a time just before a pull that did not see it. Every cursor is
 * moved back by this much; re-sent records are harmless (devices upsert).
 */
export const CURSOR_OVERLAP_MS = 30_000;

const SYNC_TASK_POPULATE: PopulateOptions[] = [
  ...TASK_POPULATE,
  { path: 'createdBy', select: PUBLIC_USER_SELECT },
  { path: 'project', select: 'name' },
  { path: 'workspace', select: 'name type' },
];

export interface SyncChanges {
  serverTime: Date;
  /** Send back as `since` next time. */
  cursor: Date;
  /** More changes are waiting: call again with `cursor` straight away. */
  hasMore: boolean;
  /** Every workspace I belong to (always complete). */
  workspaces: WorkspaceView[];
  /** Every project I can see (always complete): drop anything else locally. */
  projectIds: string[];
  /** Changed records. Tasks carry `deletedAt` when deleted. */
  projects: ProjectRecord[];
  tasks: TaskRecord[];
  labels: LabelRecord[];
  notes: NoteRecord[];
  /** Hard-deleted records (only when `since` was sent). */
  deleted: { labels: string[]; notes: string[] };
}

interface Page<T> {
  items: T[];
  /** Where the next pull must start for this kind, when it was cut short. */
  next: Date | null;
}

/**
 * The offline-sync change feed: everything the user can see that changed
 * since a cursor, scoped by the same access rules as every other read.
 */
@Injectable()
export class SyncService {
  constructor(
    @InjectModel(Task.name) private readonly taskModel: Model<Task>,
    @InjectModel(Project.name) private readonly projectModel: Model<Project>,
    @InjectModel(Label.name) private readonly labelModel: Model<Label>,
    @InjectModel(Note.name) private readonly noteModel: Model<Note>,
    private readonly workspaces: WorkspacesService,
    private readonly projectAccess: ProjectAccessService,
    private readonly tombstones: TombstonesService,
  ) {}

  async changes(
    userId: string,
    query: SyncChangesQueryDto,
  ): Promise<SyncChanges> {
    const serverTime = new Date();
    const since = query.since ?? null;
    const limit = query.limit;
    const user = toObjectId(userId);

    const workspaces = await this.workspaces.listForUser(userId);
    const workspaceIds = workspaces.map((w) => toObjectId(String(w._id)));
    const projectIds = await this.projectAccess.accessibleProjectIds(
      userId,
      workspaceIds,
    );

    // A first download skips deleted records; later pulls include them.
    const live = since ? {} : { deletedAt: null };
    const [projects, tasks, labels, notes, deletedLabels, deletedNotes] =
      await Promise.all([
        this.page<ProjectRecord>(
          this.projectModel,
          // Deleted projects, and ones I lost access to, are simply missing
          // from `projectIds`; their names are never sent.
          { _id: { $in: projectIds } },
          since,
          limit,
        ),
        this.page<TaskRecord>(
          this.taskModel,
          { project: { $in: projectIds }, ...live },
          since,
          limit,
          SYNC_TASK_POPULATE,
        ),
        this.page<LabelRecord>(
          this.labelModel,
          { workspace: { $in: workspaceIds } },
          since,
          limit,
        ),
        this.page<NoteRecord>(this.noteModel, { user }, since, limit),
        since
          ? this.tombstones.since(
              {
                entityType: TombstoneEntity.LABEL,
                workspace: { $in: workspaceIds },
              },
              since,
            )
          : Promise.resolve([]),
        since
          ? this.tombstones.since(
              { entityType: TombstoneEntity.NOTE, user },
              since,
            )
          : Promise.resolve([]),
      ]);

    const cutShort = [projects, tasks, labels, notes]
      .map((p) => p.next)
      .filter((d): d is Date => d !== null);
    const hasMore = cutShort.length > 0;
    const cursor = hasMore
      ? new Date(Math.min(...cutShort.map((d) => d.getTime())))
      : new Date(serverTime.getTime() - CURSOR_OVERLAP_MS);

    return {
      serverTime,
      cursor,
      hasMore,
      workspaces,
      projectIds: projectIds.map(String),
      projects: projects.items,
      tasks: tasks.items,
      labels: labels.items,
      notes: notes.items,
      deleted: { labels: deletedLabels, notes: deletedNotes },
    };
  }

  /**
   * Oldest changes first, at most `limit`. When cut short, the next pull
   * starts at the last returned `updatedAt` (inclusive). Records sharing
   * that exact time are all returned, so a page can never stall.
   */
  private async page<T extends { updatedAt: Date }>(
    model: Model<unknown>,
    filter: FilterQuery<unknown>,
    since: Date | null,
    limit: number,
    populate: PopulateOptions[] = [],
  ): Promise<Page<T>> {
    const changed = since ? { updatedAt: { $gte: since } } : {};
    const run = (extra: FilterQuery<unknown>, max?: number) => {
      let q = model
        .find({ ...filter, ...extra })
        .sort({ updatedAt: 1, _id: 1 });
      if (max) q = q.limit(max);
      for (const p of populate) q = q.populate(p);
      return q.lean<T[]>().exec();
    };

    const items = await run(changed, limit + 1);
    if (items.length <= limit) return { items, next: null };

    items.length = limit;
    const last = items[limit - 1].updatedAt;
    // Everything else stamped with that same time, so the cursor moves on.
    const seen = new Set(
      items.map((i) => String((i as unknown as { _id: Types.ObjectId })._id)),
    );
    const sameTime = (await run({ updatedAt: last })).filter(
      (i) => !seen.has(String((i as unknown as { _id: Types.ObjectId })._id)),
    );
    return {
      items: [...items, ...sameTime],
      next: new Date(last.getTime() + 1),
    };
  }
}
