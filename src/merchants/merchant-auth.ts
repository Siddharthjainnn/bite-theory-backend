import {
  CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { Request } from 'express';
import * as crypto from 'crypto';
import { looksLikeApiKey, sha256 } from './merchant.algo';

/**
 * Two ways in for a merchant:
 *  - the dashboard: phone + password → a signed session token, sent as
 *    `x-merchant-token`. 12 hours; bumping token_version signs out everywhere.
 *  - their own software: an API key, `Authorization: Bearer btm_live_…`.
 *    Only its sha256 is stored. Test keys create test deliveries that never
 *    reach a rider.
 *
 * The session secret is derived separately from the admin one, so a merchant
 * token can never pass as an admin token (and the reverse).
 */

export interface MerchantCtx {
  id: number;
  mode: 'live' | 'test';
  via: 'session' | 'key';
  keyId?: number;
}

export type MerchantReq = Request & { merchant?: MerchantCtx };

interface MerchantJwt { sub: number; typ: 'merchant'; tv: number; iat: number; exp: number }

function secret(): string {
  const base = process.env.MERCHANT_JWT_SECRET || process.env.ADMIN_JWT_SECRET || process.env.ADMIN_API_KEY || '';
  return base ? crypto.createHash('sha256').update(`merchant-session:${base}`).digest('hex') : '';
}

export function signMerchantJwt(merchantId: number, tokenVersion: number, ttlSec = 12 * 3600): string {
  const s = secret();
  if (!s) throw new Error('MERCHANT_JWT_SECRET is not configured on the server.');
  const now = Math.floor(Date.now() / 1000);
  const head = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify({ sub: merchantId, typ: 'merchant', tv: tokenVersion, iat: now, exp: now + ttlSec }))
    .toString('base64url');
  const sig = crypto.createHmac('sha256', s).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

export function verifyMerchantJwt(token: string): MerchantJwt | null {
  const s = secret();
  if (!s || !token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const want = crypto.createHmac('sha256', s).update(`${parts[0]}.${parts[1]}`).digest('base64url');
  try {
    if (!crypto.timingSafeEqual(Buffer.from(want), Buffer.from(parts[2]))) return null;
  } catch { return null; }
  try {
    const p = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as MerchantJwt;
    if (p?.typ !== 'merchant' || !(Number(p.sub) > 0) || !p.exp) return null;
    if (Math.floor(Date.now() / 1000) > Number(p.exp)) return null;
    return p;
  } catch { return null; }
}

@Injectable()
export class MerchantAuthGuard implements CanActivate {
  constructor(@InjectDataSource() private readonly ds: DataSource) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<MerchantReq>();
    const session = String(req.headers['x-merchant-token'] || '');
    const bearer = String(req.headers['authorization'] || '').replace(/^Bearer\s+/i, '').trim();

    if (session) {
      const p = verifyMerchantJwt(session);
      if (!p) throw new UnauthorizedException('Your session has ended. Please sign in again.');
      const [m] = await this.ds.query(`SELECT id, status, token_version FROM merchants WHERE id = $1`, [p.sub]);
      if (!m || Number(m.token_version) !== Number(p.tv)) {
        throw new UnauthorizedException('Your session has ended. Please sign in again.');
      }
      if (m.status === 'blocked') throw new ForbiddenException('This merchant account is blocked. Contact Bites Theory.');
      req.merchant = { id: Number(m.id), mode: 'live', via: 'session' };
      return true;
    }

    if (bearer && looksLikeApiKey(bearer)) {
      const [k] = await this.ds.query(
        `SELECT k.id, k.merchant_id, k.mode, k.revoked_at, k.last_used_at, m.status
           FROM merchant_api_keys k JOIN merchants m ON m.id = k.merchant_id
          WHERE k.key_hash = $1`, [sha256(bearer)]);
      if (!k || k.revoked_at) throw new UnauthorizedException('Invalid or revoked API key.');
      if (k.status === 'blocked') throw new ForbiddenException('This merchant account is blocked. Contact Bites Theory.');
      /* last_used_at at most once a minute, so a busy integration is not a write per call */
      if (!k.last_used_at || Date.now() - new Date(k.last_used_at).getTime() > 60_000) {
        void this.ds.query(`UPDATE merchant_api_keys SET last_used_at = now() WHERE id = $1`, [k.id]).catch(() => {});
      }
      req.merchant = { id: Number(k.merchant_id), mode: k.mode === 'test' ? 'test' : 'live', via: 'key', keyId: Number(k.id) };
      return true;
    }

    throw new UnauthorizedException('Sign in, or send your API key as "Authorization: Bearer btm_live_…".');
  }
}

/** Some routes are for the dashboard only (managing keys, the password). */
export function requireSession(req: MerchantReq): MerchantCtx {
  const m = req.merchant;
  if (!m) throw new UnauthorizedException('Sign in first.');
  if (m.via !== 'session') throw new ForbiddenException('Do this from the merchant dashboard, not with an API key.');
  return m;
}
