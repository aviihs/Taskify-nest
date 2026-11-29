import { Db, Migration } from './migration';

export const VERSIONED_COLLECTIONS = ['tasks', 'notes', 'labels', 'projects'];

/**
 * Offline sync: every task, note, label and project gets `version: 1`.
 * Additive only. Uses the raw driver so `updatedAt` is left alone (devices
 * pull by `updatedAt`, and nothing really changed). Idempotent: only
 * documents without a version are touched.
 */
export const syncVersionsMigration: Migration = {
  id: '004-sync-versions',
  async up(db: Db) {
    for (const name of VERSIONED_COLLECTIONS) {
      await db
        .collection(name)
        .updateMany({ version: { $exists: false } }, { $set: { version: 1 } });
    }
  },
};
