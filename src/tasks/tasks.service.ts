import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { FilterQuery, Model, PopulateOptions, Types } from 'mongoose';
import { Permission } from '../common/authorization/permissions';
import { TransactionRunner } from '../common/database/transaction-runner';
import { DomainEventPublisher } from '../common/events/domain-event-publisher';
import { paginate, Paginated } from '../common/pagination/pagination';
import { diffChanges } from '../common/utils/diff';
import { isDuplicateKeyError } from '../common/utils/mongo-errors';
import { containsInsensitive, toObjectId } from '../common/utils/query';
import { LabelsService } from '../labels/labels.service';
import {
  ProjectAccess,
  ProjectAccessService,
} from '../projects/project-access.service';
import { assertDateRange } from '../projects/projects.service';
import { TaskDependency } from '../task-dependencies/schemas/task-dependency.schema';
import {
  idInUse,
  versionConflict,
  versionedUpdate,
  versionFilter,
  withoutSyncFields,
} from '../sync/versioning';
import { PUBLIC_USER_SELECT } from '../users/public-user';
import { assertCan } from '../workspaces/workspace-access.service';
import {
  CreateTaskDto,
  ListTasksQueryDto,
  UpdateTaskDto,
} from './dtos/task.dto';
import { Task, TaskRecord, TaskStatus } from './schemas/task.schema';
import { TaskAccessService } from './task-access.service';
import { EMPTY_PROGRESS, Progress, progressBy } from './task-stats';

export const TASK_POPULATE: PopulateOptions[] = [
  { path: 'assignees', select: PUBLIC_USER_SELECT },
  { path: 'labels', select: 'name color' },
];

export type TaskView = TaskRecord & { subtaskProgress: Progress };

@Injectable()
export class TasksService {
  constructor(
    @InjectModel(Task.name) private readonly taskModel: Model<Task>,
    // Cascade target: edges of deleted tasks are removed.
    @InjectModel(TaskDependency.name)
    private readonly dependencyModel: Model<TaskDependency>,
    private readonly projectAccess: ProjectAccessService,
    private readonly taskAccess: TaskAccessService,
    private readonly labels: LabelsService,
    private readonly events: DomainEventPublisher,
    private readonly tx: TransactionRunner,
  ) {}

  async create(
    userId: string,
    projectId: string,
    dto: CreateTaskDto,
  ): Promise<TaskView> {
    const access = await this.projectAccess.authorize(
      userId,
      projectId,
      Permission.TASK_CREATE,
    );
    const { project } = access;
    // A retried offline create: hand back what the first attempt made.
    if (dto.id) {
      const replay = await this.findReplay(userId, projectId, dto.id);
      if (replay) return replay;
    }
    assertDateRange(dto.startDate, dto.dueDate);

    const parentTask = dto.parentTaskId
      ? await this.resolveParent(project._id, dto.parentTaskId)
      : null;
    const assigneeIds = dto.assigneeIds ?? [];
    await this.assertAssignable(access, assigneeIds);

    let created;
    try {
      created = await this.taskModel.create({
        ...(dto.id && { _id: toObjectId(dto.id) }),
        title: dto.title,
        description: dto.description,
        status: dto.status,
        priority: dto.priority,
        startDate: dto.startDate,
        dueDate: dto.dueDate,
        estimatedHours: dto.estimatedHours,
        workspace: project.workspace,
        project: project._id,
        parentTask,
        createdBy: toObjectId(userId),
        assignees: assigneeIds.map(toObjectId),
        labels: await this.labels.resolveForWorkspace(
          project.workspace,
          dto.labelIds ?? [],
        ),
        position: dto.position ?? Date.now(),
        completedAt: dto.status === TaskStatus.DONE ? new Date() : null,
      });
    } catch (error) {
      // Two retries of the same create raced; the first one won.
      if (dto.id && isDuplicateKeyError(error)) {
        const replay = await this.findReplay(userId, projectId, dto.id);
        if (replay) return replay;
      }
      throw error;
    }

    this.events.publish({
      type: 'task.created',
      actorId: userId,
      workspaceId: String(project.workspace),
      projectId: String(project._id),
      taskId: String(created._id),
      entityId: String(created._id),
      title: created.title,
      assigneeIds,
      parentTaskId: parentTask ? String(parentTask) : null,
    });
    return this.getView(created._id);
  }

  async list(
    userId: string,
    projectId: string,
    query: ListTasksQueryDto,
  ): Promise<Paginated<TaskView>> {
    const { project } = await this.projectAccess.authorize(
      userId,
      projectId,
      Permission.TASK_READ,
    );
    const filter = this.buildListFilter(project._id, userId, query);
    const direction = query.order === 'desc' ? -1 : 1;
    const sortField = query.sort ?? 'position';

    const page = (await paginate(this.taskModel, filter, query, {
      sort: { [sortField]: direction, _id: direction },
      populate: TASK_POPULATE,
    })) as Paginated<TaskRecord>;
    return { ...page, items: await this.withSubtaskProgress(page.items) };
  }

  async get(userId: string, taskId: string): Promise<TaskView> {
    const { task } = await this.taskAccess.authorize(
      userId,
      taskId,
      Permission.TASK_READ,
    );
    return this.getView(task._id);
  }

  async listSubtasks(userId: string, taskId: string): Promise<TaskView[]> {
    const { task } = await this.taskAccess.authorize(
      userId,
      taskId,
      Permission.TASK_READ,
    );
    const subtasks = await this.taskModel
      .find({ parentTask: task._id, deletedAt: null })
      .sort({ position: 1, _id: 1 })
      .populate(TASK_POPULATE)
      .lean<TaskRecord[]>()
      .exec();
    return this.withSubtaskProgress(subtasks);
  }

  async update(
    userId: string,
    taskId: string,
    dto: UpdateTaskDto,
  ): Promise<TaskView> {
    const access = await this.taskAccess.authorize(
      userId,
      taskId,
      Permission.TASK_UPDATE,
    );
    const { task } = access;
    assertDateRange(
      dto.startDate === undefined ? task.startDate : dto.startDate,
      dto.dueDate === undefined ? task.dueDate : dto.dueDate,
    );

    const { assigneeIds, labelIds, ...fields } = withoutSyncFields(dto);
    const patch: Partial<Task> = { ...fields };

    const current = task.assignees.map(String);
    const addedAssigneeIds =
      assigneeIds?.filter((id) => !current.includes(id)) ?? [];
    if (
      assigneeIds &&
      (addedAssigneeIds.length || assigneeIds.length !== current.length)
    ) {
      assertCan(access, Permission.TASK_ASSIGN);
      await this.assertAssignable(access, addedAssigneeIds);
      patch.assignees = assigneeIds.map(toObjectId);
    }
    if (labelIds) {
      patch.labels = await this.labels.resolveForWorkspace(
        task.workspace,
        labelIds,
      );
    }
    const changes = diffChanges(task, patch);
    if (!Object.keys(changes).length) return this.getView(task._id);

    // Derived bookkeeping, not part of the user-visible change history.
    if (changes.status) {
      patch.completedAt = dto.status === TaskStatus.DONE ? new Date() : null;
    }
    if (changes.dueDate) patch.dueReminderSentAt = null;

    const updated = await this.taskModel
      .findOneAndUpdate(
        { _id: task._id, ...versionFilter(dto.baseVersion) },
        versionedUpdate(patch),
        { new: true, runValidators: true },
      )
      .lean<TaskRecord>()
      .exec();
    // Changed on another device since this one last saw it.
    if (!updated) throw versionConflict(await this.getView(task._id));

    this.events.publish({
      type: 'task.updated',
      actorId: userId,
      workspaceId: String(task.workspace),
      projectId: String(task.project),
      taskId: String(task._id),
      entityId: String(task._id),
      title: updated.title,
      createdById: String(task.createdBy),
      assigneeIds: updated.assignees.map(String),
      addedAssigneeIds,
      changes,
    });
    return this.getView(task._id);
  }

  async remove(userId: string, taskId: string): Promise<void> {
    const { task } = await this.taskAccess.authorize(
      userId,
      taskId,
      Permission.TASK_DELETE,
    );
    const now = new Date();
    await this.tx.run(async (session) => {
      const ids = [
        task._id,
        ...(await this.taskModel
          .find({ parentTask: task._id, deletedAt: null })
          .session(session)
          .distinct('_id')
          .exec()),
      ];
      // Soft delete the task together with its subtasks…
      await this.taskModel
        .updateMany(
          { _id: { $in: ids }, deletedAt: null },
          { $set: { deletedAt: now }, $inc: { version: 1 } },
          { session },
        )
        .exec();
      // …and drop every dependency edge that touches one of them.
      await this.dependencyModel
        .deleteMany(
          {
            $or: [
              { blockingTask: { $in: ids } },
              { blockedTask: { $in: ids } },
            ],
          },
          { session },
        )
        .exec();
    });

    this.events.publish({
      type: 'task.deleted',
      actorId: userId,
      workspaceId: String(task.workspace),
      projectId: String(task.project),
      taskId: String(task._id),
      entityId: String(task._id),
      title: task.title,
    });
  }

  async withSubtaskProgress(tasks: TaskRecord[]): Promise<TaskView[]> {
    const progress = await progressBy(
      this.taskModel,
      'parentTask',
      tasks.filter((t) => !t.parentTask).map((t) => t._id),
    );
    return tasks.map((task) => ({
      ...task,
      subtaskProgress: progress.get(String(task._id)) ?? EMPTY_PROGRESS,
    }));
  }

  private async getView(taskId: Types.ObjectId): Promise<TaskView> {
    const task = await this.taskModel
      .findById(taskId)
      .populate(TASK_POPULATE)
      .populate({ path: 'createdBy', select: PUBLIC_USER_SELECT })
      .lean<TaskRecord>()
      .exec();
    const [view] = await this.withSubtaskProgress([task]);
    return view;
  }

  private buildListFilter(
    projectId: Types.ObjectId,
    userId: string,
    query: ListTasksQueryDto,
  ): FilterQuery<Task> {
    const filter: FilterQuery<Task> = { project: projectId, deletedAt: null };

    if (query.parentTaskId) filter.parentTask = toObjectId(query.parentTaskId);
    else if (!query.includeSubtasks) filter.parentTask = null;

    if (query.status?.length) filter.status = { $in: query.status };
    if (query.priority?.length) filter.priority = { $in: query.priority };
    if (query.labelId) filter.labels = toObjectId(query.labelId);
    if (query.assigneeId === 'me') filter.assignees = toObjectId(userId);
    else if (query.assigneeId === 'none') filter.assignees = { $size: 0 };
    else if (query.assigneeId) {
      if (!Types.ObjectId.isValid(query.assigneeId)) {
        throw new BadRequestException(
          "assigneeId must be an id, 'me' or 'none'",
        );
      }
      filter.assignees = toObjectId(query.assigneeId);
    }
    if (query.dueFrom || query.dueTo) {
      filter.dueDate = {
        ...(query.dueFrom && { $gte: query.dueFrom }),
        ...(query.dueTo && { $lte: query.dueTo }),
      };
    }
    if (query.search) {
      const regex = containsInsensitive(query.search);
      filter.$or = [{ title: regex }, { description: regex }];
    }
    return filter;
  }

  /**
   * The task an earlier attempt of the same offline create already made, or
   * null if the id is free. An id taken by anything else is refused.
   */
  private async findReplay(
    userId: string,
    projectId: string,
    id: string,
  ): Promise<TaskView | null> {
    const existing = await this.taskModel
      .findById(id)
      .select('createdBy project deletedAt')
      .lean<TaskRecord>()
      .exec();
    if (!existing) return null;
    if (
      String(existing.createdBy) !== userId ||
      String(existing.project) !== projectId
    ) {
      throw idInUse();
    }
    return this.getView(existing._id);
  }

  /** Subtasks live in the same project and nest one level deep, so trees can never cycle. */
  private async resolveParent(
    projectId: Types.ObjectId,
    parentTaskId: string,
  ): Promise<Types.ObjectId> {
    const parent = await this.taskModel
      .findOne({ _id: parentTaskId, project: projectId, deletedAt: null })
      .select('parentTask')
      .lean<TaskRecord>()
      .exec();
    if (!parent) {
      throw new BadRequestException('Parent task not found in this project');
    }
    if (parent.parentTask) {
      throw new BadRequestException('Subtasks cannot have their own subtasks');
    }
    return parent._id;
  }

  /** Only newly added assignees are checked, so removing others never fails on someone who since lost access. */
  private async assertAssignable(
    access: ProjectAccess,
    assigneeIds: string[],
  ): Promise<void> {
    const allowed = await this.projectAccess.usersWithAccess(
      access.project._id,
      assigneeIds,
    );
    if (assigneeIds.some((id) => !allowed.has(id))) {
      throw new BadRequestException(
        'Assignees must be workspace members with access to this project',
      );
    }
  }
}
