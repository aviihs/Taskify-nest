import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { Label, LabelSchema } from '../labels/schemas/label.schema';
import { Note, NoteSchema } from '../notes/schemas/note.schema';
import { ProjectsModule } from '../projects/projects.module';
import { Project, ProjectSchema } from '../projects/schemas/project.schema';
import { Task, TaskSchema } from '../tasks/schemas/task.schema';
import { WorkspacesModule } from '../workspaces/workspaces.module';
import { SyncController } from './sync.controller';
import { SyncService } from './sync.service';
import { TombstonesModule } from './tombstones.module';

/** Read-only change feed for offline-capable clients. */
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Task.name, schema: TaskSchema },
      { name: Project.name, schema: ProjectSchema },
      { name: Label.name, schema: LabelSchema },
      { name: Note.name, schema: NoteSchema },
    ]),
    WorkspacesModule,
    ProjectsModule,
    TombstonesModule,
  ],
  controllers: [SyncController],
  providers: [SyncService],
})
export class SyncModule {}
