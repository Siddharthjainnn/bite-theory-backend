import {
  BadRequestException, Body, Controller, Delete, Get, Headers, Param, ParseIntPipe, Patch, Post, Query, Req, Res,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Request, Response } from 'express';
import { AdminAuthGuard, AdminJwtPayload, Roles, verifyAdminJwt } from '../common/admin-auth.guard';
import { AuditService } from '../audit_logs/audit.service';
import { Actor, OnboardingService } from './onboarding.service';

type AdminReq = Request & { admin?: AdminJwtPayload; body: unknown };

function actorOf(req: AdminReq): Actor {
  const bearer = ((req.headers['authorization'] as string) || '').replace(/^Bearer\s+/i, '').trim();
  const a = (bearer ? verifyAdminJwt(bearer) : null) || req.admin;
  if (a && Number(a.sub) > 0) return { name: a.name || a.email || `admin#${a.sub}`, id: Number(a.sub), role: a.role || null };
  return { name: 'Owner (master key)', id: null, role: 'super_admin' };
}

/**
 * /api/rider-onboarding — admin-run rider KYC. Every route needs an admin.
 * Photos: POST /:id/documents/:kind with the image bytes as the body
 * (Content-Type image/jpeg), capture details in x-* headers.
 */
@UseGuards(AdminAuthGuard)
@Controller('rider-onboarding')
export class OnboardingController {
  constructor(private readonly svc: OnboardingService, private readonly audit: AuditService) {}

  @Get()
  list(@Query('status') status?: string) {
    return this.svc.list(status);
  }

  @Post()
  async create(@Body() b: { riderId?: number }, @Req() req: AdminReq) {
    const r = await this.svc.create({ riderId: b?.riderId ? Number(b.riderId) : undefined }, actorOf(req));
    void this.audit.log('rider_onboarding_start', 'rider_applications', r.id, { riderId: b?.riderId ?? null }, req);
    return r;
  }

  @Get(':id')
  get(@Param('id', ParseIntPipe) id: number) {
    return this.svc.get(id);
  }

  @Patch(':id')
  update(@Param('id', ParseIntPipe) id: number, @Body() b: Record<string, unknown>, @Req() req: AdminReq) {
    return this.svc.update(id, b || {}, actorOf(req));
  }

  @Throttle({ default: { limit: 40, ttl: 60000 } })
  @Post(':id/documents/:kind')
  async upload(
    @Param('id', ParseIntPipe) id: number, @Param('kind') kind: string, @Req() req: AdminReq,
    @Headers() h: Record<string, string>,
  ) {
    if (!Buffer.isBuffer(req.body)) throw new BadRequestException('Send the photo as image/jpeg');
    const r = await this.svc.upload(id, kind, req.body, {
      source: h['x-source'], capturedAt: h['x-captured-at'], lat: h['x-lat'], lng: h['x-lng'],
      accuracy: h['x-accuracy'], width: h['x-width'], height: h['x-height'], device: h['user-agent'],
    }, actorOf(req));
    void this.audit.log('rider_doc_upload', 'rider_applications', id, { kind, size: r.size, duplicateOf: r.duplicateOf }, req);
    return r;
  }

  /** The decrypted photo, never cached; every view is logged. */
  @Roles('delivery_manager')
  @Get(':id/documents/:kind')
  async view(@Param('id', ParseIntPipe) id: number, @Param('kind') kind: string, @Req() req: AdminReq, @Res() res: Response) {
    const d = await this.svc.document(id, kind);
    void this.audit.log('rider_doc_view', 'rider_applications', id, { kind }, req);
    res.set({
      'Content-Type': d.mime,
      'Cache-Control': 'no-store, private',
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': 'inline',
    });
    res.send(d.bytes);
  }

  @Delete(':id/documents/:kind')
  async removeDocument(@Param('id', ParseIntPipe) id: number, @Param('kind') kind: string, @Req() req: AdminReq) {
    const r = await this.svc.removeDocument(id, kind);
    void this.audit.log('rider_doc_delete', 'rider_applications', id, { kind }, req);
    return r;
  }

  @Roles('delivery_manager')
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  @Get(':id/reveal/:field')
  async reveal(@Param('id', ParseIntPipe) id: number, @Param('field') field: string, @Req() req: AdminReq) {
    const r = await this.svc.reveal(id, field);
    void this.audit.log('rider_kyc_reveal', 'rider_applications', id, { field }, req);
    return r;
  }

  @Post(':id/submit')
  async submit(@Param('id', ParseIntPipe) id: number, @Req() req: AdminReq) {
    const r = await this.svc.submit(id, actorOf(req));
    void this.audit.log('rider_onboarding_submit', 'rider_applications', id, {}, req);
    return r;
  }

  @Roles('delivery_manager')
  @Post(':id/approve')
  async approve(@Param('id', ParseIntPipe) id: number, @Req() req: AdminReq) {
    const r = await this.svc.approve(id, actorOf(req));
    void this.audit.log('rider_onboarding_approve', 'rider_applications', id, { riderId: r.riderId }, req);
    return r;
  }

  @Roles('delivery_manager')
  @Post(':id/reject')
  async reject(@Param('id', ParseIntPipe) id: number, @Body() b: { reason?: string }, @Req() req: AdminReq) {
    const r = await this.svc.reject(id, String(b?.reason || ''), actorOf(req));
    void this.audit.log('rider_onboarding_reject', 'rider_applications', id, { reason: b?.reason }, req);
    return r;
  }

  @Roles('delivery_manager')
  @Post(':id/reopen')
  async reopen(@Param('id', ParseIntPipe) id: number, @Req() req: AdminReq) {
    const r = await this.svc.reopen(id);
    void this.audit.log('rider_onboarding_reopen', 'rider_applications', id, {}, req);
    return r;
  }

  @Roles('super_admin')
  @Delete(':id')
  async remove(@Param('id', ParseIntPipe) id: number, @Req() req: AdminReq) {
    const r = await this.svc.remove(id);
    void this.audit.log('rider_onboarding_erase', 'rider_applications', id, {}, req);
    return r;
  }
}
