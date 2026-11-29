import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { TransactionRunner } from '../common/database/transaction-runner';
import { isDuplicateKeyError } from '../common/utils/mongo-errors';
import { toObjectId } from '../common/utils/query';
import { TombstoneEntity } from '../sync/schemas/tombstone.schema';
import { TombstonesService } from '../sync/tombstones.service';
import {
  idInUse,
  versionConflict,
  versionedUpdate,
  versionFilter,
} from '../sync/versioning';
import {
  CreateNoteDto,
  ListNotesQueryDto,
  UpdateNoteDto,
} from './dtos/note.dto';
import { Note, NoteRecord } from './schemas/note.schema';

/** A reminder set a few seconds in the past (slow typing, clock skew) is fine. */
const PAST_GRACE_MS = 60_000;
const MAX_NOTES_LISTED = 200;

/** Private notes: every query is scoped to the owner. */
@Injectable()
export class NotesService {
  constructor(
    @InjectModel(Note.name) private readonly noteModel: Model<Note>,
    private readonly tombstones: TombstonesService,
    private readonly tx: TransactionRunner,
  ) {}

  async list(userId: string, query: ListNotesQueryDto): Promise<NoteRecord[]> {
    const user = toObjectId(userId);
    const now = new Date();
    const upcoming = await this.noteModel
      .find({ user, remindAt: { $gte: now } })
      .sort({ remindAt: 1 })
      .limit(MAX_NOTES_LISTED)
      .lean<NoteRecord[]>()
      .exec();
    if (query.scope === 'upcoming') return upcoming;
    const rest = await this.noteModel
      .find({
        user,
        $or: [{ remindAt: null }, { remindAt: { $lt: now } }],
      })
      .sort({ updatedAt: -1 })
      .limit(MAX_NOTES_LISTED)
      .lean<NoteRecord[]>()
      .exec();
    return [...upcoming, ...rest];
  }

  async create(userId: string, dto: CreateNoteDto): Promise<NoteRecord> {
    // A retried offline create: hand back what the first attempt made.
    if (dto.id) {
      const replay = await this.findReplay(userId, dto.id);
      if (replay) return replay;
    }
    this.assertFuture(dto.remindAt);
    try {
      const note = await this.noteModel.create({
        ...(dto.id && { _id: toObjectId(dto.id) }),
        user: toObjectId(userId),
        title: dto.title,
        description: dto.description ?? '',
        remindAt: dto.remindAt ?? null,
      });
      return note.toObject() as NoteRecord;
    } catch (error) {
      if (dto.id && isDuplicateKeyError(error)) {
        const replay = await this.findReplay(userId, dto.id);
        if (replay) return replay;
      }
      throw error;
    }
  }

  async update(
    userId: string,
    noteId: string,
    dto: UpdateNoteDto,
  ): Promise<NoteRecord> {
    const existing = await this.find(userId, noteId);
    const patch: Partial<Note> = {};
    if (dto.title !== undefined) patch.title = dto.title;
    if (dto.description !== undefined) patch.description = dto.description;
    if (dto.remindAt !== undefined) {
      const changed =
        (dto.remindAt?.getTime() ?? null) !==
        (existing.remindAt?.getTime() ?? null);
      if (changed) {
        this.assertFuture(dto.remindAt);
        patch.remindAt = dto.remindAt;
        // A new time gets its own reminder.
        patch.reminderSentAt = null;
      }
    }
    // Nothing to change: no new version, and no conflict to report.
    if (!Object.keys(patch).length) return existing;
    const updated = await this.noteModel
      .findOneAndUpdate(
        {
          _id: existing._id,
          user: existing.user,
          ...versionFilter(dto.baseVersion),
        },
        versionedUpdate(patch),
        { new: true, runValidators: true },
      )
      .lean<NoteRecord>()
      .exec();
    if (!updated) {
      // Changed on another device since this one last saw it (or deleted).
      throw versionConflict(await this.find(userId, noteId));
    }
    return updated;
  }

  async remove(userId: string, noteId: string): Promise<void> {
    const user = toObjectId(userId);
    const deleted = await this.tx.run(async (session) => {
      const result = await this.noteModel
        .deleteOne({ _id: noteId, user }, { session })
        .exec();
      if (!result.deletedCount) return false;
      // Lets my other devices drop it on their next sync.
      await this.tombstones.record(
        {
          entityType: TombstoneEntity.NOTE,
          entityId: toObjectId(noteId),
          user,
        },
        session,
      );
      return true;
    });
    if (!deleted) throw new NotFoundException('Note not found');
  }

  /** My note with this id from an earlier attempt, null if the id is free. */
  private async findReplay(
    userId: string,
    id: string,
  ): Promise<NoteRecord | null> {
    const existing = await this.noteModel
      .findById(id)
      .lean<NoteRecord>()
      .exec();
    if (!existing) return null;
    if (String(existing.user) !== userId) throw idInUse();
    return existing;
  }

  private async find(userId: string, noteId: string): Promise<NoteRecord> {
    const note = await this.noteModel
      .findOne({ _id: noteId, user: toObjectId(userId) })
      .lean<NoteRecord>()
      .exec();
    // Someone else's note is "not found", never "forbidden".
    if (!note) throw new NotFoundException('Note not found');
    return note;
  }

  private assertFuture(remindAt: Date | null | undefined): void {
    if (remindAt && remindAt.getTime() < Date.now() - PAST_GRACE_MS) {
      throw new BadRequestException('Pick a reminder time in the future');
    }
  }
}
