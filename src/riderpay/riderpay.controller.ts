import {
  Body, Controller, Get, Headers, Param, ParseIntPipe, Post, Put, Req, UnauthorizedException, UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Request } from 'express';
import { AdminAuthGuard, AdminJwtPayload, Roles, verifyAdminJwt } from '../common/admin-auth.guard';
import { RiderAuthGuard, riderIdFromReq } from '../common/rider-auth.guard';
import { RiderPayService } from './riderpay.service';

type AdminReq = Request & { admin?: AdminJwtPayload; rawBody?: Buffer };

/** The person at the screen (their own admin JWT first; the shared key = "Admin"). */
function actor(req: AdminReq): string {
  const bearer = ((req.headers['authorization'] as string) || '').replace(/^Bearer\s+/i, '').trim();
  const a = (bearer ? verifyAdminJwt(bearer) : null) || req.admin;
  return (a && (a.name || a.email)) || 'Admin';
}

function rider(req: Request): number {
  const id = riderIdFromReq(req);
  if (!id) throw new UnauthorizedException('Rider session expired. Log in again.');
  return id;
}

/**
 * /api/rider-pay — daily rider pay and cash handling.
 *  Rider (x-rider-token):  GET me · PUT me/vpa · POST me/deposit/upi(+/verify) · POST me/handover(+/cancel)
 *  Counter (POS staff):    GET handover/:code · POST handover/:code/receive
 *  Admin:                  GET settlement · PUT config · POST run · POST manual · POST payouts/:id/retry
 *                          GET vpa-requests · POST riders/:id/vpa
 *  RazorpayX → us:         POST razorpayx-webhook (signature-verified)
 */
@Controller('rider-pay')
export class RiderPayController {
  constructor(private readonly svc: RiderPayService) {}

  /* ── rider ── */

  @UseGuards(RiderAuthGuard)
  @Get('me')
  me(@Req() req: Request) {
    return this.svc.me(rider(req));
  }

  @UseGuards(RiderAuthGuard)
  @Put('me/vpa')
  vpa(@Req() req: Request, @Body() b: { vpa?: string; name?: string }) {
    return this.svc.requestVpa(rider(req), String(b?.vpa || ''), String(b?.name || ''));
  }

  @UseGuards(RiderAuthGuard)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Post('me/deposit/upi')
  upiStart(@Req() req: Request, @Body() b: { amount?: number }) {
    return this.svc.upiStart(rider(req), Number(b?.amount));
  }

  @UseGuards(RiderAuthGuard)
  @Post('me/deposit/upi/verify')
  upiVerify(@Req() req: Request, @Body() b: { orderId?: string; paymentId?: string; signature?: string }) {
    return this.svc.upiVerify(rider(req), String(b?.orderId || ''), String(b?.paymentId || ''), String(b?.signature || ''));
  }

  @UseGuards(RiderAuthGuard)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Post('me/handover')
  handover(@Req() req: Request, @Body() b: { amount?: number }) {
    return this.svc.handoverStart(rider(req), Number(b?.amount));
  }

  @UseGuards(RiderAuthGuard)
  @Post('me/handover/cancel')
  handoverCancel(@Req() req: Request) {
    return this.svc.handoverCancel(rider(req));
  }

  /* ── counter ── */

  @UseGuards(AdminAuthGuard)
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @Get('handover/:code')
  lookup(@Param('code') code: string) {
    return this.svc.handoverLookup(code);
  }

  @UseGuards(AdminAuthGuard)
  @Post('handover/:code/receive')
  receive(@Param('code') code: string, @Body() b: { amount?: number; outletId?: number }, @Req() req: AdminReq) {
    return this.svc.handoverReceive(code, Number(b?.amount), b?.outletId ? Number(b.outletId) : null, actor(req));
  }

  /* ── admin ── */

  @UseGuards(AdminAuthGuard)
  @Get('settlement')
  settlement() {
    return this.svc.settlement();
  }

  @UseGuards(AdminAuthGuard)
  @Roles('finance_manager')
  @Put('config')
  setConfig(@Body() b: Record<string, unknown>) {
    return this.svc.setConfig({
      mode: b?.mode as string | undefined,
      runAtMin: b?.runAtMin == null ? undefined : Number(b.runAtMin),
      minPayout: b?.minPayout == null ? undefined : Number(b.minPayout),
      maxAuto: b?.maxAuto == null ? undefined : Number(b.maxAuto),
      netting: typeof b?.netting === 'boolean' ? b.netting : undefined,
      startAt: typeof b?.startAt === 'string' ? b.startAt : undefined,
    });
  }

  @UseGuards(AdminAuthGuard)
  @Roles('finance_manager')
  @Post('run')
  run(@Body() b: { riderIds?: number[] }, @Req() req: AdminReq) {
    const ids = Array.isArray(b?.riderIds) ? b.riderIds.map(Number).filter((n) => n > 0) : undefined;
    return this.svc.run('admin', actor(req), ids);
  }

  @UseGuards(AdminAuthGuard)
  @Roles('finance_manager')
  @Post('manual')
  manual(@Body() b: { riderId: number; amount: number; method?: string; utr?: string; note?: string }, @Req() req: AdminReq) {
    return this.svc.manualPayout(b || ({} as never), actor(req));
  }

  @UseGuards(AdminAuthGuard)
  @Roles('finance_manager')
  @Post('payouts/:id/retry')
  retry(@Param('id', ParseIntPipe) id: number, @Req() req: AdminReq) {
    return this.svc.retry(id, actor(req));
  }

  @UseGuards(AdminAuthGuard)
  @Get('vpa-requests')
  vpaRequests() {
    return this.svc.vpaRequests();
  }

  @UseGuards(AdminAuthGuard)
  @Roles('finance_manager', 'delivery_manager')
  @Post('riders/:id/vpa')
  decideVpa(@Param('id', ParseIntPipe) id: number, @Body() b: { action?: string; vpa?: string; name?: string }) {
    const action = (['approve', 'reject', 'set'].includes(String(b?.action)) ? b.action : 'approve') as 'approve' | 'reject' | 'set';
    return this.svc.decideVpa(id, action, b?.vpa, b?.name);
  }

  /* ── RazorpayX → us ── */

  @Post('razorpayx-webhook')
  webhook(@Req() req: AdminReq, @Headers('x-razorpay-signature') sig: string) {
    const raw = req.rawBody;
    if (!raw || !this.svc.rzp.webhookSignatureOk(raw, sig || '')) throw new UnauthorizedException('Invalid webhook signature');
    return this.svc.onPayoutWebhook(JSON.parse(raw.toString('utf8')));
  }
}
