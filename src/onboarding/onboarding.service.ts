import {
  BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import * as crypto from 'crypto';
import { DataSource } from 'typeorm';
import { blindIndex, docKeyReady, imageType, open, openText, seal, sealText } from './doc-crypto';
import {
  AppFields, BLOOD, DOC_KINDS, DOC_LABEL, DocKind, VEHICLE_TYPES, VehicleType, clean, daysUntil,
  motorVehicle, normMobile, requiredDocs, submitProblems, upperNoSpace, validAadhaar, validAccount,
  validDl, validIfsc, validPan, validPincode, validVehicleNo, validVpa,
} from './onboarding.algo';

/* eslint-disable @typescript-eslint/no-explicit-any -- raw SQL rows */

export const CONSENT_VERSION = 'rider-terms-2026-12-03';
const MAX_BYTES = 3 * 1024 * 1024;
const MIN_BYTES = 8 * 1024;
const updated = (res: any): any[] => (Array.isArray(res) && Array.isArray(res[0]) ? res[0] : res);
/* node-pg turns a DATE into a Date at LOCAL midnight: read local parts, not UTC */
const pad = (n: number) => String(n).padStart(2, '0');
const ymd = (d: any) => (!d ? null : d instanceof Date
  ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` : String(d).slice(0, 10));
const istToday = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);

export type Actor = { name: string; id: number | null; role: string | null };

/**
 * Admin-run rider onboarding.
 *  - Photos come only from the live camera in the admin page; each is checked
 *    to be a real image, stamped with capture time/place, encrypted (AES-256-GCM,
 *    bound to its application + kind) and stored in Postgres, never on a CDN.
 *  - PAN, DL and bank account numbers are stored encrypted with a blind index
 *    for duplicate checks; Aadhaar keeps only its last 4 digits.
 *  - Submit needs every required field and photo; approval needs a second
 *    admin (or a super admin) and creates / activates the delivery partner.
 *  - Every document view, number reveal, approval, rejection and deletion is
 *    written to audit_logs.
 */
@Injectable()
export class OnboardingService {
  private readonly log = new Logger('Onboarding');
  private ifscCache = new Map<string, { bank: string; branch: string } | null>();

  constructor(@InjectDataSource() private readonly ds: DataSource) {}

  private needKey() {
    if (!docKeyReady()) {
      throw new BadRequestException('Document encryption is not set up: add RIDER_DOC_KEY on the server first.');
    }
  }

  private async row(id: number): Promise<any> {
    const [r] = await this.ds.query(`SELECT * FROM rider_applications WHERE id = $1`, [id]);
    if (!r) throw new NotFoundException('Application not found');
    return r;
  }

  private async docKinds(id: number): Promise<string[]> {
    const r = await this.ds.query(`SELECT kind FROM rider_documents WHERE application_id = $1`, [id]);
    return r.map((x: any) => x.kind);
  }

  private fields(r: any): AppFields {
    return {
      fullName: r.full_name || '', dob: ymd(r.dob) || '', gender: r.gender, bloodGroup: r.blood_group,
      mobile: r.mobile || '', altMobile: r.alt_mobile || '', email: r.email,
      currentAddress: r.current_address || '', currentPincode: r.current_pincode || '',
      permanentAddress: r.permanent_address || '', permanentPincode: r.permanent_pincode || '',
      emergencyName: r.emergency_name || '', emergencyRelation: r.emergency_relation || '', emergencyMobile: r.emergency_mobile || '',
      aadhaarLast4: r.aadhaar_last4 || '', panLast4: r.pan_last4 || '', hasPan: !!r.pan_enc,
      vehicleType: r.vehicle_type || '', vehicleNumber: r.vehicle_number || '', vehicleModel: r.vehicle_model || '',
      dlLast4: r.dl_last4 || '', hasDl: !!r.dl_enc, dlExpiry: ymd(r.dl_expiry) || '', insuranceExpiry: ymd(r.insurance_expiry) || '',
      bankHolder: r.bank_holder || '', bankLast4: r.bank_last4 || '', hasBank: !!r.bank_enc, bankIfsc: r.bank_ifsc || '',
      upiVpa: r.upi_vpa || '', consentAt: r.consent_at ? new Date(r.consent_at).toISOString() : null,
    };
  }

  /* ── list / create / read ───────────────────────────────────────────── */

  async list(status?: string) {
    const st = ['draft', 'submitted', 'approved', 'rejected'].includes(String(status)) ? status : null;
    const rows = await this.ds.query(
      `SELECT a.id, a.status, a.full_name, a.mobile, a.vehicle_type, a.vehicle_number, a.rider_id,
              a.dl_expiry, a.insurance_expiry, a.created_by, a.decided_by, a.reject_reason,
              a.created_at, a.updated_at, a.submitted_at, a.decided_at,
              (SELECT COUNT(*)::int FROM rider_documents d WHERE d.application_id = a.id) AS docs,
              (SELECT array_agg(kind) FROM rider_documents d WHERE d.application_id = a.id) AS kinds
         FROM rider_applications a
        WHERE ($1::text IS NULL OR a.status = $1)
        ORDER BY CASE a.status WHEN 'submitted' THEN 0 WHEN 'draft' THEN 1 ELSE 2 END, a.updated_at DESC
        LIMIT 300`, [st]);
    const today = istToday();
    return rows.map((r: any) => {
      const need = requiredDocs(r.vehicle_type);
      const have: string[] = r.kinds || [];
      const exp = [
        r.dl_expiry ? { what: 'Driving licence', days: daysUntil(ymd(r.dl_expiry)!, today) } : null,
        r.insurance_expiry ? { what: 'Insurance', days: daysUntil(ymd(r.insurance_expiry)!, today) } : null,
      ].filter((x) => x && x.days <= 30);
      return {
        id: Number(r.id), status: r.status, name: r.full_name, mobile: r.mobile,
        vehicleType: r.vehicle_type, vehicleNumber: r.vehicle_number, riderId: r.rider_id ? Number(r.rider_id) : null,
        docs: need.filter((k) => have.includes(k)).length, docsNeeded: need.length,
        expiring: exp, createdBy: r.created_by, decidedBy: r.decided_by, rejectReason: r.reject_reason,
        createdAt: r.created_at, updatedAt: r.updated_at, submittedAt: r.submitted_at, decidedAt: r.decided_at,
      };
    });
  }

  async create(d: { riderId?: number }, actor: Actor) {
    let pre: any = {};
    if (d?.riderId) {
      const [r] = await this.ds.query(`SELECT id, name, mobile, vehicle_no FROM delivery_partners WHERE id = $1`, [d.riderId]);
      if (!r) throw new NotFoundException('Rider not found');
      const [open1] = await this.ds.query(
        `SELECT id FROM rider_applications WHERE rider_id = $1 AND status IN ('draft','submitted') LIMIT 1`, [r.id]);
      if (open1) return { id: Number(open1.id), existing: true };
      pre = { rider_id: r.id, full_name: clean(r.name, 80) || null, mobile: normMobile(r.mobile) || null, vehicle_number: upperNoSpace(r.vehicle_no).slice(0, 12) || null };
    }
    const [a] = await this.ds.query(
      `INSERT INTO rider_applications (rider_id, full_name, mobile, vehicle_number, created_by, created_by_id)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [pre.rider_id || null, pre.full_name || null, pre.mobile || null, pre.vehicle_number || null, actor.name, actor.id]);
    return { id: Number(a.id) };
  }

  async get(id: number) {
    const r = await this.row(id);
    const docs = await this.ds.query(
      `SELECT kind, mime, size_bytes AS size, width, height, captured_at AS "capturedAt", uploaded_at AS "uploadedAt",
              lat::float AS lat, lng::float AS lng, accuracy_m AS accuracy, uploaded_by AS "uploadedBy"
         FROM rider_documents WHERE application_id = $1 ORDER BY uploaded_at`, [id]);
    const f = this.fields(r);
    const today = istToday();
    return {
      id: Number(r.id), status: r.status, riderId: r.rider_id ? Number(r.rider_id) : null,
      ...f,
      bankName: r.bank_name, bankBranch: r.bank_branch, notes: r.notes,
      createdBy: r.created_by, createdById: r.created_by_id ? Number(r.created_by_id) : null,
      createdAt: r.created_at, submittedAt: r.submitted_at,
      decidedBy: r.decided_by, decidedAt: r.decided_at, rejectReason: r.reject_reason,
      consentVersion: r.consent_version, consentBy: r.consent_by,
      docs,
      required: requiredDocs(f.vehicleType as VehicleType),
      labels: DOC_LABEL,
      problems: submitProblems(f, docs.map((x: any) => x.kind), today),
      duplicates: await this.duplicates(r),
      keyReady: docKeyReady(),
    };
  }

  /** Other riders / applications sharing a number, licence, account, PAN or vehicle. */
  private async duplicates(r: any) {
    const out: { field: string; with: string; status: string; reason?: string }[] = [];
    const id = Number(r.id);
    const check = async (field: string, col: string, val: string | null) => {
      if (!val) return;
      const rows = await this.ds.query(
        `SELECT id, full_name, status, reject_reason FROM rider_applications WHERE ${col} = $1 AND id <> $2 LIMIT 5`, [val, id]);
      for (const x of rows) out.push({ field, with: `${x.full_name || 'Application'} (#${x.id})`, status: x.status, reason: x.reject_reason || undefined });
    };
    await check('Mobile', 'mobile', r.mobile);
    await check('Driving licence', 'dl_hash', r.dl_hash);
    await check('Bank account', 'bank_hash', r.bank_hash);
    await check('PAN', 'pan_hash', r.pan_hash);
    await check('Vehicle number', 'vehicle_number', r.vehicle_number);
    if (r.mobile) {
      const riders = await this.ds.query(
        `SELECT id, name FROM delivery_partners WHERE regexp_replace(COALESCE(mobile,''), '\\D', '', 'g') LIKE '%' || $1
            AND ($2::bigint IS NULL OR id <> $2) LIMIT 3`, [r.mobile, r.rider_id || null]);
      for (const x of riders) out.push({ field: 'Mobile', with: `Existing rider ${x.name} (rider #${x.id})`, status: 'rider' });
    }
    if (r.vehicle_number) {
      const riders = await this.ds.query(
        `SELECT id, name FROM delivery_partners WHERE upper(regexp_replace(COALESCE(vehicle_no,''), '[\\s.-]', '', 'g')) = $1
            AND ($2::bigint IS NULL OR id <> $2) LIMIT 3`, [r.vehicle_number, r.rider_id || null]);
      for (const x of riders) out.push({ field: 'Vehicle number', with: `Existing rider ${x.name} (rider #${x.id})`, status: 'rider' });
    }
    return out;
  }

  /* ── edit ───────────────────────────────────────────────────────────── */

  private editable(r: any) {
    if (r.status !== 'draft' && r.status !== 'submitted') {
      throw new BadRequestException(`This application is ${r.status}. Reopen it to make changes.`);
    }
  }

  async update(id: number, d: Record<string, any>, actor: Actor) {
    const r = await this.row(id);
    this.editable(r);
    const set: Record<string, unknown> = {};
    const bad: string[] = [];
    const has = (k: string) => Object.prototype.hasOwnProperty.call(d, k);

    const text = (k: string, col: string, max: number) => { if (has(k)) set[col] = clean(d[k], max) || null; };
    text('fullName', 'full_name', 80);
    text('email', 'email', 120);
    text('currentAddress', 'current_address', 300);
    text('permanentAddress', 'permanent_address', 300);
    text('emergencyName', 'emergency_name', 80);
    text('emergencyRelation', 'emergency_relation', 30);
    text('vehicleModel', 'vehicle_model', 60);
    text('bankHolder', 'bank_holder', 80);
    text('notes', 'notes', 500);
    if (has('gender')) set.gender = ['male', 'female', 'other'].includes(d.gender) ? d.gender : null;
    if (has('bloodGroup')) set.blood_group = BLOOD.includes(d.bloodGroup) ? d.bloodGroup : null;
    if (has('dob')) {
      const v = String(d.dob || '');
      if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) bad.push('Date of birth'); else set.dob = v || null;
    }
    for (const [k, col] of [['mobile', 'mobile'], ['altMobile', 'alt_mobile'], ['emergencyMobile', 'emergency_mobile']] as const) {
      if (!has(k)) continue;
      const m = normMobile(d[k]);
      if (d[k] && !m) bad.push(k === 'mobile' ? 'Mobile number' : k === 'altMobile' ? 'Alternate mobile' : 'Emergency mobile');
      else set[col] = m || null;
    }
    for (const [k, col] of [['currentPincode', 'current_pincode'], ['permanentPincode', 'permanent_pincode']] as const) {
      if (!has(k)) continue;
      const p = String(d[k] || '').replace(/\D/g, '');
      if (p && !validPincode(p)) bad.push('Pincode'); else set[col] = p || null;
    }
    if (has('vehicleType')) set.vehicle_type = VEHICLE_TYPES.includes(d.vehicleType) ? d.vehicleType : null;
    const vt: VehicleType = (set.vehicle_type ?? r.vehicle_type) as VehicleType;
    if (has('vehicleNumber')) {
      const v = upperNoSpace(d.vehicleNumber).slice(0, 12);
      if (v && motorVehicle(vt) && !validVehicleNo(v)) bad.push('Vehicle number (like MP09AB1234)');
      else set.vehicle_number = v || null;
    }
    for (const [k, col] of [['dlExpiry', 'dl_expiry'], ['insuranceExpiry', 'insurance_expiry']] as const) {
      if (!has(k)) continue;
      const v = String(d[k] || '');
      if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) bad.push('Expiry date'); else set[col] = v || null;
    }
    if (has('bankIfsc')) {
      const v = upperNoSpace(d.bankIfsc);
      if (v && !validIfsc(v)) bad.push('IFSC (like SBIN0001234)');
      else {
        set.bank_ifsc = v || null;
        const info = v ? await this.ifsc(v) : null;
        set.bank_name = info?.bank || null;
        set.bank_branch = info?.branch || null;
      }
    }
    if (has('upiVpa')) {
      const v = String(d.upiVpa || '').trim();
      if (v && !validVpa(v)) bad.push('UPI ID'); else set.upi_vpa = v || null;
    }

    /* Sensitive numbers: typed once, never stored in the clear. */
    if (has('aadhaar') && d.aadhaar) {
      const a = String(d.aadhaar).replace(/\D/g, '');
      if (!validAadhaar(a)) bad.push('Aadhaar number (12 digits, check it again)');
      else set.aadhaar_last4 = a.slice(-4);
    }
    const sealed = (k: string, kind: string, val: string, ok: boolean, label: string) => {
      if (!ok) { bad.push(label); return; }
      this.needKey();
      set[`${kind}_enc`] = sealText(val, `app:${id}:${kind}`);
      set[`${kind}_hash`] = blindIndex(kind, val);
      set[`${kind}_last4`] = val.slice(-4);
    };
    if (has('pan') && d.pan) { const v = upperNoSpace(d.pan); sealed('pan', 'pan', v, validPan(v), 'PAN (like ABCDE1234F)'); }
    if (has('dl') && d.dl) { const v = upperNoSpace(d.dl); sealed('dl', 'dl', v, validDl(v), 'Driving licence number'); }
    if (has('bankAccount') && d.bankAccount) {
      const v = String(d.bankAccount).replace(/\s/g, '');
      if (has('bankAccountConfirm') && String(d.bankAccountConfirm).replace(/\s/g, '') !== v) bad.push('Account numbers do not match');
      else sealed('bankAccount', 'bank', v, validAccount(v), 'Bank account number (9–18 digits)');
    }
    if (has('consent')) {
      if (d.consent === true) {
        set.consent_at = new Date().toISOString();
        set.consent_version = CONSENT_VERSION;
        set.consent_by = actor.name;
      } else { set.consent_at = null; }
    }
    if (has('captureLat') && Number.isFinite(Number(d.captureLat))) set.capture_lat = Number(d.captureLat);
    if (has('captureLng') && Number.isFinite(Number(d.captureLng))) set.capture_lng = Number(d.captureLng);

    if (bad.length) throw new BadRequestException(`Check: ${bad.join(', ')}`);
    const cols = Object.keys(set);
    if (cols.length) {
      const sql = `UPDATE rider_applications SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1`;
      await this.ds.query(sql, [id, ...cols.map((c) => set[c])]);
    }
    return this.get(id);
  }

  /** IFSC → bank + branch (Razorpay's free IFSC service). Never fails the save. */
  private async ifsc(code: string) {
    if (this.ifscCache.has(code)) return this.ifscCache.get(code)!;
    try {
      const r = await fetch(`https://ifsc.razorpay.com/${encodeURIComponent(code)}`, { signal: AbortSignal.timeout(4000) });
      const j: any = r.ok ? await r.json() : null;
      const v = j?.BANK ? { bank: String(j.BANK).slice(0, 80), branch: String(j.BRANCH || '').slice(0, 120) } : null;
      this.ifscCache.set(code, v);
      return v;
    } catch { return null; }
  }

  /* ── documents ──────────────────────────────────────────────────────── */

  async upload(id: number, kind: string, body: Buffer, meta: Record<string, string | undefined>, actor: Actor) {
    this.needKey();
    if (!DOC_KINDS.includes(kind as DocKind)) throw new BadRequestException('Unknown document');
    const r = await this.row(id);
    this.editable(r);
    if (!Buffer.isBuffer(body) || body.length < MIN_BYTES) throw new BadRequestException('Photo is empty or too small. Take it again.');
    if (body.length > MAX_BYTES) throw new BadRequestException('Photo is too large.');
    const mime = imageType(body);
    if (!mime) throw new BadRequestException('Not a photo.');
    if (meta.source !== 'camera') throw new BadRequestException('Photos must be taken live with the camera.');
    const cap = Date.parse(String(meta.capturedAt || ''));
    if (!Number.isFinite(cap) || Math.abs(Date.now() - cap) > 15 * 60_000) {
      throw new BadRequestException('Photo time does not match. Check the phone\'s clock and take it again.');
    }
    const num = (v: unknown) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
    const s = seal(body, `${id}:${kind}`);
    await this.ds.query(
      `INSERT INTO rider_documents (application_id, kind, mime, size_bytes, sha256, iv, tag, data, width, height,
                                    captured_at, lat, lng, accuracy_m, source, device, uploaded_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'camera',$15,$16)
       ON CONFLICT (application_id, kind) DO UPDATE SET
         mime=EXCLUDED.mime, size_bytes=EXCLUDED.size_bytes, sha256=EXCLUDED.sha256, iv=EXCLUDED.iv, tag=EXCLUDED.tag,
         data=EXCLUDED.data, width=EXCLUDED.width, height=EXCLUDED.height, captured_at=EXCLUDED.captured_at,
         uploaded_at=now(), lat=EXCLUDED.lat, lng=EXCLUDED.lng, accuracy_m=EXCLUDED.accuracy_m,
         device=EXCLUDED.device, uploaded_by=EXCLUDED.uploaded_by`,
      [id, kind, mime, body.length, crypto.createHash('sha256').update(body).digest('hex'), s.iv, s.tag, s.data,
       num(meta.width), num(meta.height), new Date(cap).toISOString(), num(meta.lat), num(meta.lng),
       num(meta.accuracy) == null ? null : Math.round(num(meta.accuracy)!), String(meta.device || '').slice(0, 200), actor.name]);
    await this.ds.query(`UPDATE rider_applications SET updated_at = now() WHERE id = $1`, [id]);
    /* the same photo used for two documents (or two riders) is a red flag */
    const [dup] = await this.ds.query(
      `SELECT application_id, kind FROM rider_documents
        WHERE sha256 = $1 AND NOT (application_id = $2 AND kind = $3) LIMIT 1`,
      [crypto.createHash('sha256').update(body).digest('hex'), id, kind]);
    return { ok: true, kind, size: body.length, duplicateOf: dup ? { applicationId: Number(dup.application_id), kind: dup.kind } : null };
  }

  async document(id: number, kind: string): Promise<{ mime: string; bytes: Buffer }> {
    this.needKey();
    const [d] = await this.ds.query(
      `SELECT mime, iv, tag, data FROM rider_documents WHERE application_id = $1 AND kind = $2`, [id, kind]);
    if (!d) throw new NotFoundException('Photo not found');
    try {
      return { mime: d.mime, bytes: open({ iv: d.iv, tag: d.tag, data: d.data }, `${id}:${kind}`) };
    } catch {
      this.log.error(`document ${id}/${kind} failed its integrity check (tampered, or a different RIDER_DOC_KEY)`);
      throw new ConflictException('This photo failed its tamper check. Take it again.');
    }
  }

  async removeDocument(id: number, kind: string) {
    const r = await this.row(id);
    this.editable(r);
    await this.ds.query(`DELETE FROM rider_documents WHERE application_id = $1 AND kind = $2`, [id, kind]);
    return { ok: true };
  }

  /** Full PAN / DL / account number, for an admin who needs it (logged). */
  async reveal(id: number, field: string) {
    this.needKey();
    const map: Record<string, string> = { pan: 'pan', dl: 'dl', bank: 'bank' };
    const k = map[field];
    if (!k) throw new BadRequestException('Unknown field');
    const r = await this.row(id);
    const v = r[`${k}_enc`];
    if (!v) throw new NotFoundException('Not entered');
    return { field, value: openText(v, `app:${id}:${k}`) };
  }

  /* ── workflow ───────────────────────────────────────────────────────── */

  async submit(id: number, actor: Actor) {
    const r = await this.row(id);
    if (r.status !== 'draft') throw new BadRequestException(`Already ${r.status}.`);
    const p = submitProblems(this.fields(r), await this.docKinds(id), istToday());
    if (p.length) throw new BadRequestException(`Still needed: ${p.join(', ')}`);
    await this.ds.query(
      `UPDATE rider_applications SET status = 'submitted', submitted_at = now(), updated_at = now() WHERE id = $1`, [id]);
    this.log.log(`application ${id} submitted by ${actor.name}`);
    return this.get(id);
  }

  async approve(id: number, actor: Actor) {
    const r = await this.row(id);
    if (r.status !== 'submitted') throw new BadRequestException('Only a submitted application can be approved.');
    /* Maker-checker: the admin who filled it in can't also approve it, unless
       they are the super admin (or the owner's master key). */
    if (actor.id && r.created_by_id && Number(r.created_by_id) === actor.id && actor.role !== 'super_admin') {
      throw new ForbiddenException('Someone other than the person who filled this in must approve it.');
    }
    const p = submitProblems(this.fields(r), await this.docKinds(id), istToday());
    if (p.length) throw new BadRequestException(`Can't approve yet: ${p.join(', ')}`);
    const riderId = await this.ds.transaction(async (m) => {
      const clash = await m.query(
        `SELECT id, name FROM delivery_partners
          WHERE regexp_replace(COALESCE(mobile,''), '\\D', '', 'g') LIKE '%' || $1 AND ($2::bigint IS NULL OR id <> $2) LIMIT 1`,
        [r.mobile, r.rider_id || null]);
      if (clash.length) throw new BadRequestException(`Mobile ${r.mobile} already belongs to rider ${clash[0].name}.`);
      let rid = r.rider_id ? Number(r.rider_id) : null;
      if (rid) {
        await m.query(
          `UPDATE delivery_partners SET name = $2, mobile = $3, vehicle_no = $4, is_active = true WHERE id = $1`,
          [rid, r.full_name, r.mobile, r.vehicle_number]);
      } else {
        const [x] = await m.query(
          `INSERT INTO delivery_partners (name, mobile, vehicle_no, is_active, is_available, created_at, shift_status)
           VALUES ($1,$2,$3,true,true,now(),'offline') RETURNING id`, [r.full_name, r.mobile, r.vehicle_number]);
        rid = Number(x.id);
      }
      if (r.upi_vpa) {
        await m.query(`UPDATE delivery_partners SET payout_vpa = $2, payout_name = $3 WHERE id = $1`,
          [rid, r.upi_vpa, (r.bank_holder || r.full_name || '').slice(0, 60)]);
      }
      await m.query(
        `UPDATE rider_applications SET status = 'approved', rider_id = $2, decided_by = $3, decided_by_id = $4,
                decided_at = now(), reject_reason = NULL, updated_at = now() WHERE id = $1`,
        [id, rid, actor.name, actor.id]);
      return rid;
    });
    return { ok: true, riderId };
  }

  async reject(id: number, reason: string, actor: Actor) {
    const why = clean(reason, 300);
    if (why.length < 5) throw new BadRequestException('Write the reason for rejecting.');
    const r = await this.row(id);
    if (r.status !== 'submitted' && r.status !== 'draft') throw new BadRequestException(`Already ${r.status}.`);
    await this.ds.query(
      `UPDATE rider_applications SET status = 'rejected', reject_reason = $2, decided_by = $3, decided_by_id = $4,
              decided_at = now(), updated_at = now() WHERE id = $1`, [id, why, actor.name, actor.id]);
    return { ok: true };
  }

  async reopen(id: number) {
    const r = updated(await this.ds.query(
      `UPDATE rider_applications SET status = 'draft', updated_at = now()
        WHERE id = $1 AND status IN ('submitted','rejected') RETURNING id`, [id]));
    if (!r.length) throw new BadRequestException('Only a submitted or rejected application can be reopened.');
    return this.get(id);
  }

  /** Erase an application and all its photos (rider asked, or it was a mistake). */
  async remove(id: number) {
    const r = await this.row(id);
    if (r.status === 'approved') throw new BadRequestException('An approved rider\'s KYC can\'t be deleted here.');
    await this.ds.query(`DELETE FROM rider_applications WHERE id = $1`, [id]);
    return { ok: true };
  }
}
