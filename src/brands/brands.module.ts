import { Global, Module } from '@nestjs/common';
import { SettingsModule } from '../settings/settings.module';
import { BrandsService } from './brands.service';
import { BrandsController } from './brands.controller';

/** Brands (Bites Theory, Pearl Platter): global so every module can scope by brand. */
@Global()
@Module({
  imports: [SettingsModule],
  controllers: [BrandsController],
  providers: [BrandsService],
  exports: [BrandsService],
})
export class BrandsModule {}
