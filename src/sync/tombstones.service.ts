import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import {
  Tombstone,
  TombstoneEntity,
  TombstoneRecord,
} from './schemas/tombstone.schema';

@Injectable()
export class TombstonesService {
  constructor(
    @InjectModel(Tombstone.name)
    private readonly tombstoneModel: Model<Tombstone>,
  ) {}

  /** Records a hard delete. Pass the session of the delete's transaction. */
  async record(
    entry: {
      entityType: TombstoneEntity;
      entityId: Types.ObjectId;
      workspace?: Types.ObjectId | null;
      user?: Types.ObjectId | null;
    },
    session?: ClientSession,
  ): Promise<void> {
    await this.tombstoneModel.create(
      [
        {
          entityType: entry.entityType,
          entityId: entry.entityId,
          workspace: entry.workspace ?? null,
          user: entry.user ?? null,
          deletedAt: new Date(),
        },
      ],
      { session },
    );
  }

  async since(
    filter: {
      entityType: TombstoneEntity;
      workspace?: { $in: Types.ObjectId[] };
      user?: Types.ObjectId;
    },
    since: Date,
  ): Promise<string[]> {
    const rows = await this.tombstoneModel
      .find({ ...filter, deletedAt: { $gte: since } })
      .select('entityId')
      .lean<TombstoneRecord[]>()
      .exec();
    return [...new Set(rows.map((r) => String(r.entityId)))];
  }
}
