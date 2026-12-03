import {
  BadRequestException, Body, Controller, Delete, Get, Param, ParseIntPipe, Patch, Post, Put, Query, Req, UseGuards,
} from '@nestjs/common';
import { Request } from 'express';
import { AdminAuthGuard, Roles } from '../common/admin-auth.guard';
import { RiderAuthGuard } from '../common/rider-auth.guard';
import { IncentiveInput, IncentivesService } from './incentives.service';

type RiderReq = Request & { riderId?: number };

/**
 * /api/incentives — rider incentive schemes, bonus credits and weekly payouts.
 * Admin routes: AdminAuthGuard. Rider route: /incentives/me (rider token).
 */
@Controller('incentives')
export class IncentivesController {
  constructor(private readonly svc: IncentivesService) {}

  /* ── rider ── */

  @UseGuards(RiderAuthGuard)
  @Get('me')
  me(@Req() req: RiderReq) {
    if (!req.riderId) throw new BadRequestException('Rider only');
    return this.svc.me(Number(req.riderId));
  }

  /* ── admin: schemes ── */

  @UseGuards(AdminAuthGuard)
  @Get()
  list() {
    return this.svc.list();
  }

  @UseGuards(AdminAuthGuard)
  @Post()
  create(@Body() body: IncentiveInput) {
    return this.svc.create(body || {});
  }

  @UseGuards(AdminAuthGuard)
  @Patch(':id')
  update(@Param('id', ParseIntPipe) id: number, @Body() body: IncentiveInput) {
    return this.svc.update(id, body || {});
  }

  @UseGuards(AdminAuthGuard)
  @Delete(':id')
  remove(@Param('id', ParseIntPipe) id: number) {
    return this.svc.remove(id);
  }

  /** Rain mode: one switch. */
  @UseGuards(AdminAuthGuard)
  @Post('surge')
  surge(@Body() body: { on?: unknown; amount?: unknown }) {
    return this.svc.surge(body?.on === true, body?.amount == null ? undefined : Number(body.amount));
  }

  @UseGuards(AdminAuthGuard)
  @Get('budget')
  budget() {
    return this.svc.budget();
  }

  @UseGuards(AdminAuthGuard)
  @Roles('finance_manager', 'delivery_manager')
  @Put('budget')
  setBudget(@Body() body: { budget?: unknown }) {
    return this.svc.setBudget(Number(body?.budget));
  }

  /* ── admin: weekly payouts ── */

  @UseGuards(AdminAuthGuard)
  @Get('payouts')
  payouts(@Query('week') week?: string) {
    return this.svc.payouts(week);
  }

  @UseGuards(AdminAuthGuard)
  @Roles('finance_manager', 'delivery_manager')
  @Post('payouts')
  recordPayout(@Body() body: {
    riderId: number; weekStart: string; amount?: number; cashAdjusted?: number;
    method?: string; ref?: string; note?: string;
  }) {
    return this.svc.recordPayout(body || ({} as never));
  }
}
