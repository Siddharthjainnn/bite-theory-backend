import {
  Body, Controller, Delete, Get, Headers, Param, ParseIntPipe, Post, Put, Query, Req, UseGuards,
} from '@nestjs/common';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import { MerchantAuthGuard, MerchantReq, requireSession } from './merchant-auth';
import { MerchantsService } from './merchants.service';
import { WebhooksService } from './webhooks.service';

/**
 * /api/merchant-api/v1 — what a partner kitchen calls: its dashboard (session
 * token) and its own software (API key). Every query is scoped to the caller's
 * merchant id from the credential, never from the URL or body.
 */
@Controller('merchant-api/v1/auth')
export class MerchantAuthController {
  constructor(private readonly svc: MerchantsService) {}

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('login')
  login(@Body() b: { phone?: string; password?: string }) {
    return this.svc.login(b?.phone, b?.password);
  }
}

@UseGuards(MerchantAuthGuard)
@Throttle({ default: { limit: 300, ttl: 60_000 } })
@Controller('merchant-api/v1')
export class MerchantApiController {
  constructor(private readonly svc: MerchantsService, private readonly hooks: WebhooksService) {}

  @Get('me')
  me(@Req() req: MerchantReq) {
    return this.svc.me(req.merchant!);
  }

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('me/password')
  password(@Req() req: MerchantReq, @Body() b: { current?: string; next?: string }) {
    return this.svc.changePassword(requireSession(req), b?.current, b?.next);
  }

  /* ─────────── deliveries ─────────── */

  @Post('quote')
  quote(@Req() req: MerchantReq, @Body() b: unknown) {
    return this.svc.quote(req.merchant!, b);
  }

  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @Post('deliveries')
  create(@Req() req: MerchantReq, @Body() b: unknown, @Headers('idempotency-key') idem?: string) {
    const m = req.merchant!;
    return this.svc.createDelivery(m, b || {}, idem, m.via === 'session' ? 'dashboard' : 'api');
  }

  @SkipThrottle()
  @Get('deliveries')
  list(@Req() req: MerchantReq, @Query() q: Record<string, string>) {
    const m = req.merchant!;
    return this.svc.deliveries(m.id, { ...q, test: m.mode === 'test' });
  }

  @Get('deliveries/ref/:ref')
  byRef(@Req() req: MerchantReq, @Param('ref') ref: string) {
    return this.svc.deliveryByRef(req.merchant!, ref);
  }

  @SkipThrottle()
  @Get('deliveries/:id')
  one(@Req() req: MerchantReq, @Param('id', ParseIntPipe) id: number) {
    return this.svc.delivery(req.merchant!, id);
  }

  @Post('deliveries/:id/ready')
  ready(@Req() req: MerchantReq, @Param('id', ParseIntPipe) id: number) {
    return this.svc.markReady(req.merchant!, id);
  }

  @Post('deliveries/:id/cancel')
  cancel(@Req() req: MerchantReq, @Param('id', ParseIntPipe) id: number, @Body() b: { reason?: string }) {
    return this.svc.cancel(req.merchant!, id, b?.reason, { by: 'the kitchen' });
  }

  @Post('deliveries/:id/simulate')
  simulate(@Req() req: MerchantReq, @Param('id', ParseIntPipe) id: number) {
    return this.svc.simulate(req.merchant!, id);
  }

  /* ─────────── money ─────────── */

  @Get('statement')
  statement(@Req() req: MerchantReq, @Query('from') from?: string, @Query('to') to?: string) {
    return this.svc.statement(req.merchant!.id, from, to);
  }

  @Get('settlements')
  settlements(@Req() req: MerchantReq) {
    return this.svc.settlements(req.merchant!.id);
  }

  /* ─────────── keys and webhooks: dashboard only ─────────── */

  @Get('keys')
  keys(@Req() req: MerchantReq) {
    return this.svc.keys(requireSession(req).id);
  }

  @Post('keys')
  createKey(@Req() req: MerchantReq, @Body() b: { label?: string; mode?: string }) {
    return this.svc.createKey(requireSession(req).id, b, 'Merchant dashboard');
  }

  @Delete('keys/:keyId')
  revokeKey(@Req() req: MerchantReq, @Param('keyId', ParseIntPipe) keyId: number) {
    return this.svc.revokeKey(requireSession(req).id, keyId);
  }

  @Put('webhook')
  setWebhook(@Req() req: MerchantReq, @Body() b: { url?: string }) {
    return this.svc.setWebhook(requireSession(req).id, b?.url);
  }

  @Post('webhook/rotate')
  rotate(@Req() req: MerchantReq) {
    return this.svc.rotateWebhookSecret(requireSession(req).id);
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('webhook/test')
  test(@Req() req: MerchantReq) {
    return this.hooks.ping(requireSession(req).id);
  }

  @Get('webhook/events')
  events(@Req() req: MerchantReq) {
    return this.svc.webhookEvents(requireSession(req).id);
  }

  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('webhook/events/:id/resend')
  resend(@Req() req: MerchantReq, @Param('id', ParseIntPipe) id: number) {
    return this.hooks.resend(requireSession(req).id, id);
  }
}

/** /api/merchant-track/:token — the customer's public tracking link. */
@Controller('merchant-track')
export class MerchantTrackController {
  constructor(private readonly svc: MerchantsService) {}

  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Get(':token')
  track(@Param('token') token: string) {
    return this.svc.track(token);
  }
}
