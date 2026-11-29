import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Permission } from '../common/authorization/permissions';
import { TransactionRunner } from '../common/database/transaction-runner';
import { DomainEventPublisher } from '../common/events/domain-event-publisher';
import { isDuplicateKeyError } from '../common/utils/mongo-errors';
import { toObjectId, toObjectIds } from '../common/utils/query';
import { TombstoneEntity } from '../sync/schemas/tombstone.schema';
import { TombstonesService } from '../sync/tombstones.service';
import {
  idInUse,
  versionConflict,
  versionedUpdate,
  versionFilter,
  withoutSyncFields,
} from '../sync/versioning';
import { Task } from '../tasks/schemas/task.schema';
import { WorkspaceAccessService } from '../workspaces/workspace-access.service';
import { CreateLabelDto, UpdateLabelDto } from './dtos/label.dto';
import { Label, LabelRecord } from './schemas/label.schema';

const CASE_INSENSITIVE = { locale: 'en', strength: 2 };

@Injectable()
export class LabelsService {
  constructor(
    @InjectModel(Label.name) private readonly labelModel: Model<Label>,
    // Cascade target: a deleted label is removed from every task.
    @InjectModel(Task.name) private readonly taskModel: Model<Task>,
    private readonly access: WorkspaceAccessService,
    private readonly events: DomainEventPublisher,
    private readonly tx: TransactionRunner,
    private readonly tombstones: TombstonesService,
  ) {}

  async list(userId: string, workspaceId: string): Promise<LabelRecord[]> {
    const { workspace } = await this.access.authorize(
      userId,
      workspaceId,
      Permission.WORKSPACE_READ,
    );
    return this.labelModel
      .find({ workspace: workspace._id })
      .collation(CASE_INSENSITIVE)
      .sort({ name: 1 })
      .lean<LabelRecord[]>()
      .exec();
  }

  async create(
    userId: string,
    workspaceId: string,
    dto: CreateLabelDto,
  ): Promise<LabelRecord> {
    const { workspace } = await this.access.authorize(
      userId,
      workspaceId,
      Permission.LABEL_MANAGE,
    );
    const { id, ...fields } = dto;
    // A retried offline create: hand back what the first attempt made.
    if (id) {
      const replay = await this.findReplay(userId, workspace._id, id);
      if (replay) return replay;
    }
    try {
      return await this.saveUnique(async () => {
        const label = await this.labelModel.create({
          ...fields,
          ...(id && { _id: toObjectId(id) }),
          workspace: workspace._id,
          createdBy: toObjectId(userId),
        });
        return label.toObject() as LabelRecord;
      });
    } catch (error) {
      // Two retries raced: the duplicate is the id, not the name.
      if (id) {
        const replay = await this.findReplay(userId, workspace._id, id);
        if (replay) return replay;
      }
      throw error;
    }
  }

  async update(
    userId: string,
    labelId: string,
    dto: UpdateLabelDto,
  ): Promise<LabelRecord> {
    const label = await this.authorizeLabel(userId, labelId);
    const patch = withoutSyncFields(dto);
    if (!Object.keys(patch).length) return label;
    const updated = await this.saveUnique(() =>
      this.labelModel
        .findOneAndUpdate(
          { _id: label._id, ...versionFilter(dto.baseVersion) },
          versionedUpdate(patch),
          { new: true, runValidators: true },
        )
        .lean<LabelRecord>()
        .exec(),
    );
    if (!updated) {
      // Changed on another device since this one last saw it.
      throw versionConflict(
        await this.labelModel.findById(label._id).lean<LabelRecord>().exec(),
      );
    }
    return updated;
  }

  async remove(userId: string, labelId: string): Promise<void> {
    const label = await this.authorizeLabel(userId, labelId);
    await this.tx.run(async (session) => {
      await this.labelModel.deleteOne({ _id: label._id }, { session }).exec();
      await this.taskModel
        .updateMany(
          { workspace: label.workspace, labels: label._id },
          // A new version, so an offline edit of the same task's labels is
          // merged instead of putting the deleted label back.
          { $pull: { labels: label._id }, $inc: { version: 1 } },
          { session },
        )
        .exec();
      await this.tombstones.record(
        {
          entityType: TombstoneEntity.LABEL,
          entityId: label._id,
          workspace: label.workspace,
        },
        session,
      );
    });
    this.events.publish({
      type: 'label.deleted',
      actorId: userId,
      workspaceId: String(label.workspace),
      entityId: String(label._id),
      name: label.name,
    });
  }

  /** Validates that every label id belongs to the workspace; returns them de-duplicated. */
  async resolveForWorkspace(
    workspaceId: Types.ObjectId,
    labelIds: string[],
  ): Promise<Types.ObjectId[]> {
    const ids = toObjectIds([...new Set(labelIds)]);
    if (!ids.length) return [];
    const found = await this.labelModel
      .countDocuments({ _id: { $in: ids }, workspace: workspaceId })
      .exec();
    if (found !== ids.length) {
      throw new BadRequestException(
        'One or more labels do not belong to this workspace',
      );
    }
    return ids;
  }

  private async authorizeLabel(
    userId: string,
    labelId: string,
  ): Promise<LabelRecord> {
    const label = await this.labelModel
      .findById(labelId)
      .lean<LabelRecord>()
      .exec();
    if (!label) throw new NotFoundException('Label not found');
    await this.access.authorize(
      userId,
      label.workspace,
      Permission.LABEL_MANAGE,
    );
    return label;
  }

  /** My label with this id from an earlier attempt, null if the id is free. */
  private async findReplay(
    userId: string,
    workspace: Types.ObjectId,
    id: string,
  ): Promise<LabelRecord | null> {
    const existing = await this.labelModel
      .findById(id)
      .lean<LabelRecord>()
      .exec();
    if (!existing) return null;
    if (
      String(existing.createdBy) !== userId ||
      String(existing.workspace) !== String(workspace)
    ) {
      throw idInUse();
    }
    return existing;
  }

  private async saveUnique<T>(save: () => Promise<T>): Promise<T> {
    try {
      return await save();
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        throw new ConflictException('A label with this name already exists');
      }
      throw error;
    }
  }
}
