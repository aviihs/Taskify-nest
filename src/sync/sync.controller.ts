import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { AuthUser } from '../common/types/auth-user';
import { SyncChangesQueryDto } from './dtos/sync.dto';
import { SyncService } from './sync.service';

@ApiTags('Sync')
@ApiBearerAuth('JWT-auth')
@Controller('sync')
export class SyncController {
  constructor(private readonly sync: SyncService) {}

  @Get('changes')
  @ApiOperation({
    summary:
      'Offline sync: workspaces, projects, tasks, labels and notes changed since a cursor',
  })
  changes(@CurrentUser() user: AuthUser, @Query() query: SyncChangesQueryDto) {
    return this.sync.changes(user.id, query);
  }
}
