import { IsInt as IsIntB } from 'class-validator';
import { IsOptional, IsString, IsNumber, IsBoolean } from 'class-validator';

export class CreateBannerDto {
  /** multi-brand: which brand (coupons: leave empty for both) */
  @IsOptional() @IsIntB()
  brandId?: number | null;

  @IsOptional()
  @IsString()
  title?: string;

  @IsOptional()
  @IsString()
  imageUrl?: string;

  @IsOptional()
  @IsString()
  linkUrl?: string;

  @IsOptional()
  @IsString()
  position?: string;

  @IsOptional()
  @IsNumber()
  sortOrder?: number;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

}
