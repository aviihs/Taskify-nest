import {
  ApiProperty,
  ApiPropertyOptional,
  IntersectionType,
  OmitType,
  PartialType,
} from '@nestjs/swagger';
import {
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';
import { BaseVersionDto, ClientIdDto } from '../../sync/versioning';

export class CreateLabelDto extends ClientIdDto {
  @ApiProperty({ example: 'Backend' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(40)
  name: string;

  @ApiPropertyOptional({ example: '#2563eb' })
  @IsOptional()
  @Matches(/^#[0-9a-fA-F]{6}$/, {
    message: 'color must be a hex color like #2563eb',
  })
  color?: string;
}

export class UpdateLabelDto extends IntersectionType(
  PartialType(OmitType(CreateLabelDto, ['id'] as const)),
  BaseVersionDto,
) {}
