import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsNumber, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

/** Story 2.5 — query params for `GET /catalogue`. */
export class BrowseCatalogueDto {
  @ApiProperty({ description: 'Consumer latitude.', example: 4.0511 })
  @Type(() => Number)
  @IsNumber()
  @Min(-90)
  @Max(90)
  lat!: number;

  @ApiProperty({ description: 'Consumer longitude.', example: 9.7679 })
  @Type(() => Number)
  @IsNumber()
  @Min(-180)
  @Max(180)
  lng!: number;

  @ApiProperty({
    description:
      'Max distance to fetch in km. Defaults to 10 (covers Douala metro). ' +
      'Catalogue groups results into 3 plans (≤2km, ≤5km, >5km) regardless.',
    required: false,
    example: 10,
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0.5)
  @Max(50)
  radiusKm?: number;

  @ApiProperty({
    description:
      'Free-text search — matches vendor name, badge, or any in-stock menu item name ' +
      '(e.g. "Ndolé" surfaces vendors that serve Ndolé even if the dish isn\'t in their name).',
    required: false,
    example: 'Ndolé',
  })
  @IsOptional()
  @IsString()
  @MaxLength(80)
  q?: string;

  @ApiProperty({
    description:
      'Page size. Defaults to 20. The response carries a `nextCursor` — pass it back ' +
      'as `cursor` to fetch the next page (keyset pagination over distance).',
    required: false,
    example: 20,
    minimum: 1,
    maximum: 50,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;

  @ApiProperty({
    description:
      "Opaque pagination cursor from a previous response's `nextCursor`. Omit for the " +
      "first page. Encodes the last-seen vendor's distance + id, so paging is stable " +
      'even if vendors open/close between requests.',
    required: false,
  })
  @IsOptional()
  @IsString()
  @MaxLength(256)
  cursor?: string;
}
