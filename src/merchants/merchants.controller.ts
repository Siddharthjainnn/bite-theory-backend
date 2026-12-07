import {
  Body, Controller, Delete, Get, Param, ParseIntPipe, Patch, Post, Put, Query, Req, UseGuards,
} from '@nestjs/common';
import { Request } from 'express';
import { AdminAuthGuard, AdminJwtPayload, verifyAdminJwt } from '../common/admin-auth.guard';
import { AuditService } from '../audit_logs/audit.service';
import { Actor, MerchantsService } from './merchants.service';
import { WebhooksService } from './webhooks.service';

type AdminReq = Request & { admin?: AdminJwtPayload };

function actorOf(req: AdminReq): Actor {
  const bearer = ((req.headers['authorization'] as string) || '').replace(/^Bearer\s+/i, '').trim();
  const a = (bearer ? verifyAdminJwt(bearer) : null) || req.admin;
  if (a && Number(a.sub) > 0) return { name: a.name || a.email || `admin#${a.sub}`, id: Number(a.sub) };
  return { name: 'Owner (master key)', id: null };
}

/**
 * /api/merchants — Admin → Merchants: partner kitchens, their keys, their
 * deliveries, statements and settlements. Every route needs an admin; the
 * section guard maps /merchants to the "merchants" section.
 */
@UseGuards(AdminAuthGuard)
@Controller('merchants')
export class MerchantsController {
  constructor(
    private readonly svc: MerchantsService,
    private readonly hooks: WebhooksService,
    private readonly audit: AuditService,
  ) {}

  @Get()
  list() {
    return this.svc.list();
  }

  /** Every partner parcel still moving (the live board). */
  @Get('live')
  live() {
    return this.svc.live();
  }

  @Get('deliveries')
  allDeliveries(@Query() q: Record<string, string>) {
    return this.svc.deliveries(null, { ...q, test: q.test === '1' });
  }

  @Post('deliveries/:orderId/cancel')
  async cancelDelivery(
    @Param('orderId', ParseIntPipe) orderId: number,
    @Body() b: { reason?: string; waiveFee?: boolean }, @Req() req: AdminReq,
  ) {
    const actor = actorOf(req);
    const r = await this.svc.cancel(null, orderId, b?.reason, { waiveFee: !!b?.waiveFee, by: `Bites Theory (${actor.name})` });
    void this.audit.log('merchant_delivery_cancel', 'orders', orderId, { reason: b?.reason ?? null, waiveFee: !!b?.waiveFee }, req);
    return r;
  }

  @Post()
  async create(@Body() b: Record<string, any>, @Req() req: AdminReq) {
    const r = await this.svc.create(b, actorOf(req));
    void this.audit.log('merchant_create', 'merchants', r.merchant.id, { name: r.merchant.name, phone: r.merchant.phone }, req);
    return r;
  }

  @Get(':id')
  get(@Param('id', ParseIntPipe) id: number) {
    return this.svc.get(id);
  }

  @Patch(':id')
  async update(@Param('id', ParseIntPipe) id: number, @Body() b: Record<string, any>, @Req() req: AdminReq) {
    const r = await this.svc.update(id, b);
    void this.audit.log('merchant_update', 'merchants', id, { fields: Object.keys(b || {}) }, req);
    return r;
  }

  @Post(':id/password')
  async resetPassword(@Param('id', ParseIntPipe) id: number, @Req() req: AdminReq) {
    const r = await this.svc.resetPassword(id);
    void this.audit.log('merchant_password_reset', 'merchants', id, {}, req);
    return r;
  }

  @Get(':id/keys')
  keys(@Param('id', ParseIntPipe) id: number) {
    return this.svc.keys(id);
  }

  @Post(':id/keys')
  async createKey(@Param('id', ParseIntPipe) id: number, @Body() b: { label?: string; mode?: string }, @Req() req: AdminReq) {
    const actor = actorOf(req);
    const r = await this.svc.createKey(id, b, `Bites Theory (${actor.name})`);
    void this.audit.log('merchant_key_create', 'merchants', id, { keyId: r.id, mode: r.mode, prefix: r.prefix }, req);
    return r;
  }

  @Delete(':id/keys/:keyId')
  async revokeKey(@Param('id', ParseIntPipe) id: number, @Param('keyId', ParseIntPipe) keyId: number, @Req() req: AdminReq) {
    const r = await this.svc.revokeKey(id, keyId);
    void this.audit.log('merchant_key_revoke', 'merchants', id, { keyId }, req);
    return r;
  }

  @Put(':id/webhook')
  async setWebhook(@Param('id', ParseIntPipe) id: number, @Body() b: { url?: string }, @Req() req: AdminReq) {
    const r = await this.svc.setWebhook(id, b?.url);
    void this.audit.log('merchant_webhook_set', 'merchants', id, { url: r.url }, req);
    return r;
  }

  @Get(':id/webhook/events')
  webhookEvents(@Param('id', ParseIntPipe) id: number) {
    return this.svc.webhookEvents(id);
  }

  @Post(':id/webhook/test')
  pingWebhook(@Param('id', ParseIntPipe) id: number) {
    return this.hooks.ping(id);
  }

  @Get(':id/deliveries')
  deliveries(@Param('id', ParseIntPipe) id: number, @Query() q: Record<string, string>) {
    return this.svc.deliveries(id, { ...q, test: q.test === '1' });
  }

  @Get(':id/statement')
  statement(@Param('id', ParseIntPipe) id: number, @Query('from') from?: string, @Query('to') to?: string) {
    return this.svc.statement(id, from, to);
  }

  @Get(':id/settlements')
  settlements(@Param('id', ParseIntPipe) id: number) {
    return this.svc.settlements(id);
  }

  @Post(':id/settlements')
  async settle(@Param('id', ParseIntPipe) id: number, @Body() b: { upTo?: string; utr?: string; note?: string }, @Req() req: AdminReq) {
    const r = await this.svc.settle(id, b, actorOf(req));
    void this.audit.log('merchant_settle', 'merchant_settlements', r.id, { merchantId: id, net: r.net, utr: r.utr }, req);
    return r;
  }
}
