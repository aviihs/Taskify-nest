import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsDate, IsInt, IsOptional, Max, Min } from 'class-validator';

export const DEFAULT_SYNC_LIMIT = 500;
export const MAX_SYNC_LIMIT = 1000;

export class SyncChangesQueryDto {
  @ApiPropertyOptional({
    description:
      'The `cursor` of the previous response. Omit for a first, full download.',
    example: '2026-11-29T10:00:00.000Z',
  })
  @IsOptional()
  @Type(() => Date)
  @IsDate()
  since?: Date;

  @ApiPropertyOptional({
    description: 'Most records returned per kind (tasks, notes, …)',
    default: DEFAULT_SYNC_LIMIT,
    maximum: MAX_SYNC_LIMIT,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_SYNC_LIMIT)
  limit: number = DEFAULT_SYNC_LIMIT;
}
