import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { SchemaTypes, Types } from 'mongoose';
import { Persisted } from '../../common/types/persisted';

export enum TombstoneEntity {
  NOTE = 'note',
  LABEL = 'label',
}

/** How long deletions are remembered for devices that were offline. */
export const TOMBSTONE_TTL_DAYS = 180;

/**
 * Remembers that a hard-deleted record existed, so devices that were offline
 * learn about the deletion from `GET /sync/changes`. Tasks and projects are
 * soft deleted (`deletedAt`) and need no tombstone.
 */
@Schema({ timestamps: false, collection: 'tombstones' })
export class Tombstone {
  @Prop({
    type: String,
    enum: Object.values(TombstoneEntity),
    required: true,
  })
  entityType: TombstoneEntity;

  @Prop({ type: SchemaTypes.ObjectId, required: true })
  entityId: Types.ObjectId;

  /** Set for workspace data (labels). */
  @Prop({ type: SchemaTypes.ObjectId, ref: 'Workspace', default: null })
  workspace: Types.ObjectId | null;

  /** Set for private data (notes). */
  @Prop({ type: SchemaTypes.ObjectId, ref: 'User', default: null })
  user: Types.ObjectId | null;

  @Prop({ type: Date, required: true, default: () => new Date() })
  deletedAt: Date;
}

export type TombstoneRecord = Omit<
  Persisted<Tombstone>,
  'createdAt' | 'updatedAt'
>;
export const TombstoneSchema = SchemaFactory.createForClass(Tombstone);

TombstoneSchema.index({ workspace: 1, entityType: 1, deletedAt: 1 });
TombstoneSchema.index({ user: 1, entityType: 1, deletedAt: 1 });
TombstoneSchema.index(
  { deletedAt: 1 },
  { expireAfterSeconds: TOMBSTONE_TTL_DAYS * 24 * 60 * 60 },
);
