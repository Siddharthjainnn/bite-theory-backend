import {
  Body,
  Controller,
  Get,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Request, Response } from 'express';
import { AdminAuthGuard } from '../common/admin-auth.guard';
import { authUidFromReq } from '../common/req-auth.util';
import { StorefrontService } from './storefront.service';
import { BrandsService } from '../brands/brands.service';

/**
 * /api/storefront
 *   POST launch/notify             PUBLIC: "Notify me on opening day" (5/min per IP, unique by phone)
 *   GET  launch/subscribers        admin: count + latest (phones masked)
 *   GET  launch/subscribers.csv    admin: full list for export
 *   GET  outlets                   PUBLIC: takeaway outlets for checkout
 * The banner text, opening time, price comparison and app tiles are
 * store settings (storefrontConfig) — read with GET /settings, saved with PATCH /settings.
 */
@Controller('storefront')
export class StorefrontController {
  constructor(private readonly service: StorefrontService, private readonly brands: BrandsService) {}

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('launch/notify')
  async notify(
    @Body() body: { phone?: unknown; name?: unknown },
    @Req() req: Request,
  ) {
    return this.service.subscribe(body, authUidFromReq(req), (await this.brands.forRequest(req)).id);
  }

  @Get('outlets')
  outlets() {
    return this.service.outlets();
  }

  @UseGuards(AdminAuthGuard)
  @Get('launch/subscribers')
  async subscribers(@Req() req: Request) {
    return this.service.stats((await this.brands.forRequest(req)).id);
  }

  @UseGuards(AdminAuthGuard)
  @Get('launch/subscribers.csv')
  async csv(@Res() res: Response, @Req() req: Request) {
    res
      .status(200)
      .type('text/csv')
      .setHeader(
        'Content-Disposition',
        'attachment; filename="opening-day-list.csv"',
      );
    res.send(await this.service.csv((await this.brands.forRequest(req)).id));
  }
}
