import { Controller, Get, Post, Body, Req } from '@nestjs/common';
import { Request } from 'express';
import { FlashService } from './flash.service';
import { BrandsService } from '../brands/brands.service';

/** Flash deals, one live deal per brand (the brand comes from ?brand= / the site). */
@Controller('flash-deals')
export class FlashController {
  constructor(private readonly service: FlashService, private readonly brands: BrandsService) {}

  @Get('current')
  async current(@Req() req: Request) {
    return this.service.current((await this.brands.forRequest(req)).id);
  }

  /** admin-key writes (global AdminWriteGuard) */
  @Post('start')
  async start(@Body() b: { title?: string; discountPct: number; minutes?: number }, @Req() req: Request) {
    return this.service.startNow(b.title || '', Number(b.discountPct), Number(b.minutes || 120), (await this.brands.forRequest(req)).id);
  }

  @Post('stop')
  async stop(@Req() req: Request) {
    return this.service.stop((await this.brands.forRequest(req)).id);
  }
}
