import { ConflictException } from '@nestjs/common';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, IsMongoId, IsOptional, Min } from 'class-validator';

/**
 * Offline sync support shared by tasks, notes, labels and projects.
 *
 * - `version` starts at 1 and goes up by one on every update.
 * - An update may send `baseVersion`, the version the device last saw. If the
 *   record has moved on since, the update is refused with 409
 *   `VERSION_CONFLICT` and the current record, so the device can merge.
 *   Updates without `baseVersion` behave exactly as before (last write wins).
 * - A create may send its own `id`. Retrying the same create returns the
 *   record that already exists instead of making a duplicate.
 */
export const VERSION_CONFLICT = 'VERSION_CONFLICT';
export const ID_IN_USE = 'ID_IN_USE';

export class ClientIdDto {
  @ApiPropertyOptional({
    description:
      'Id chosen by the device (24-hex ObjectId). Retrying a create with the same id never makes a duplicate.',
  })
  @IsOptional()
  @IsMongoId()
  id?: string;
}

export class BaseVersionDto {
  @ApiPropertyOptional({
    description:
      'Version the device last saw. If the record changed since, the update is refused with 409 VERSION_CONFLICT.',
    minimum: 1,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  baseVersion?: number;
}

/**
 * Filter matching the record only while it is still at `baseVersion`.
 * Records written before migration 004 have no `version` and count as 1.
 */
export function versionFilter(baseVersion?: number): Record<string, unknown> {
  if (baseVersion === undefined) return {};
  if (baseVersion === 1) {
    return { $or: [{ version: 1 }, { version: { $exists: false } }] };
  }
  return { version: baseVersion };
}

/** Bumps the version along with the changed fields. */
export function versionedUpdate<T extends object>(
  patch: T,
): { $set: T; $inc: { version: number } } {
  return { $set: patch, $inc: { version: 1 } };
}

export function versionConflict(current: unknown): ConflictException {
  return new ConflictException({
    message: 'This item was changed on another device',
    code: VERSION_CONFLICT,
    current,
  });
}

export function idInUse(): ConflictException {
  return new ConflictException({
    message: 'This id is already in use',
    code: ID_IN_USE,
  });
}

/** Removes the sync-only fields from an update DTO, leaving the real changes. */
export function withoutSyncFields<T extends { baseVersion?: number }>(
  dto: T,
): Omit<T, 'baseVersion'> {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { baseVersion, ...rest } = dto;
  return rest;
}
