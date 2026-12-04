/**
 * Rider onboarding: the pure rules (no database), unit-tested.
 * Which documents a rider needs, and how each typed field is checked.
 */

export type VehicleType = 'bike' | 'scooter' | 'ev_scooter' | 'ev_lowspeed' | 'bicycle';
export const VEHICLE_TYPES: VehicleType[] = ['bike', 'scooter', 'ev_scooter', 'ev_lowspeed', 'bicycle'];

/** A vehicle that needs a driving licence, RC and insurance (low-speed e-bikes and cycles don't). */
export function motorVehicle(v: VehicleType | null | undefined): boolean {
  return v === 'bike' || v === 'scooter' || v === 'ev_scooter';
}

export type DocKind =
  | 'selfie' | 'rider_with_vehicle'
  | 'aadhaar_front' | 'aadhaar_back' | 'pan'
  | 'dl_front' | 'dl_back' | 'rc' | 'insurance'
  | 'vehicle_front' | 'vehicle_side'
  | 'bank_proof' | 'police_verification';

export const DOC_KINDS: DocKind[] = [
  'selfie', 'rider_with_vehicle', 'aadhaar_front', 'aadhaar_back', 'pan',
  'dl_front', 'dl_back', 'rc', 'insurance', 'vehicle_front', 'vehicle_side',
  'bank_proof', 'police_verification',
];

/** Documents that must be captured before an application can be submitted. */
export function requiredDocs(v: VehicleType | null | undefined): DocKind[] {
  const base: DocKind[] = ['selfie', 'aadhaar_front', 'aadhaar_back', 'bank_proof', 'vehicle_front', 'rider_with_vehicle'];
  if (motorVehicle(v)) base.push('dl_front', 'dl_back', 'rc', 'insurance', 'vehicle_side');
  return base;
}

/* ── field checks ───────────────────────────────────────────────────── */

export const clean = (s: unknown, max = 200) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
export const upperNoSpace = (s: unknown) => String(s ?? '').toUpperCase().replace(/[\s.-]/g, '');

export function validMobile(m: string): boolean {
  return /^[6-9]\d{9}$/.test(m);
}

/** "+91 98765-43210" → "9876543210" (or '' if not a valid Indian mobile). */
export function normMobile(m: unknown): string {
  let d = String(m ?? '').replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  return validMobile(d) ? d : '';
}

export function validPincode(p: string): boolean {
  return /^[1-9]\d{5}$/.test(p);
}

/** Age in full years on `today` (YYYY-MM-DD strings). */
export function ageOn(dob: string, today: string): number {
  const [y, m, d] = dob.split('-').map(Number);
  const [ty, tm, td] = today.split('-').map(Number);
  let a = ty - y;
  if (tm < m || (tm === m && td < d)) a--;
  return a;
}

/* Verhoeff checksum: every real Aadhaar number passes it. */
const VD = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 2, 3, 4, 0, 6, 7, 8, 9, 5], [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7], [4, 0, 1, 2, 3, 9, 5, 6, 7, 8], [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2], [7, 6, 5, 9, 8, 2, 1, 0, 4, 3], [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];
const VP = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 5, 7, 6, 2, 8, 3, 0, 9, 4], [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7], [9, 4, 5, 3, 1, 2, 6, 8, 7, 0], [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5], [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];
export function verhoeffOk(num: string): boolean {
  let c = 0;
  const digits = num.split('').reverse().map(Number);
  for (let i = 0; i < digits.length; i++) c = VD[c][VP[i % 8][digits[i]]];
  return c === 0;
}

/** 12 digits, not starting 0/1, Verhoeff-valid. Only the last 4 are ever stored. */
export function validAadhaar(a: string): boolean {
  return /^[2-9]\d{11}$/.test(a) && verhoeffOk(a);
}

export function validPan(p: string): boolean {
  return /^[A-Z]{5}\d{4}[A-Z]$/.test(p);
}

/** Indian DL: state code + RTO + year + serial, e.g. MP09 20150012345 (spaces/dashes ignored). */
export function validDl(dl: string): boolean {
  return /^[A-Z]{2}\d{2}(19|20)\d{2}\d{7}$/.test(dl) || /^[A-Z]{2}\d{2}[A-Z0-9]{7,12}$/.test(dl);
}

/** MP09AB1234, MP09A1234, MP091234 and the BH series 22BH1234AA. */
export function validVehicleNo(v: string): boolean {
  return /^[A-Z]{2}\d{1,2}[A-Z]{0,3}\d{4}$/.test(v) || /^\d{2}BH\d{4}[A-Z]{1,2}$/.test(v);
}

export function validIfsc(i: string): boolean {
  return /^[A-Z]{4}0[A-Z0-9]{6}$/.test(i);
}

export function validAccount(a: string): boolean {
  return /^\d{9,18}$/.test(a);
}

export function validVpa(v: string): boolean {
  return /^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z][a-zA-Z0-9.\-]{1,63}$/.test(v) && v.length <= 100;
}

export const BLOOD = ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'];

export type AppFields = {
  fullName?: string; dob?: string; gender?: string; bloodGroup?: string;
  mobile?: string; altMobile?: string; email?: string;
  currentAddress?: string; currentPincode?: string; permanentAddress?: string; permanentPincode?: string;
  emergencyName?: string; emergencyRelation?: string; emergencyMobile?: string;
  aadhaarLast4?: string; panLast4?: string; hasPan?: boolean;
  vehicleType?: string; vehicleNumber?: string; vehicleModel?: string;
  dlLast4?: string; hasDl?: boolean; dlExpiry?: string; insuranceExpiry?: string;
  bankHolder?: string; bankLast4?: string; hasBank?: boolean; bankIfsc?: string; upiVpa?: string;
  consentAt?: string | null;
};

/**
 * Everything still missing or wrong before an application can be submitted,
 * as short human messages. Empty list = ready.
 */
export function submitProblems(a: AppFields, docs: string[], today: string): string[] {
  const p: string[] = [];
  if (!a.fullName || a.fullName.length < 3) p.push('Full name');
  if (!a.dob) p.push('Date of birth');
  else {
    const age = ageOn(a.dob, today);
    if (age < 18) p.push('Rider must be at least 18');
    if (age > 70) p.push('Check the date of birth');
  }
  if (!a.mobile || !validMobile(a.mobile)) p.push('Mobile number');
  if (!a.altMobile || !validMobile(a.altMobile)) p.push('Alternate mobile number');
  else if (a.altMobile === a.mobile) p.push('Alternate mobile must be different');
  if (!a.currentAddress || a.currentAddress.length < 10) p.push('Current address');
  if (!a.currentPincode || !validPincode(a.currentPincode)) p.push('Current pincode');
  if (!a.permanentAddress || a.permanentAddress.length < 10) p.push('Permanent address');
  if (!a.emergencyName || a.emergencyName.length < 2) p.push('Emergency contact name');
  if (!a.emergencyRelation) p.push('Emergency contact relation');
  if (!a.emergencyMobile || !validMobile(a.emergencyMobile)) p.push('Emergency contact mobile');
  else if (a.emergencyMobile === a.mobile) p.push('Emergency number must be someone else\'s');
  if (!a.aadhaarLast4) p.push('Aadhaar number');
  const vt = a.vehicleType as VehicleType;
  if (!VEHICLE_TYPES.includes(vt)) p.push('Vehicle type');
  if (vt !== 'bicycle' && (!a.vehicleNumber || (motorVehicle(vt) && !validVehicleNo(a.vehicleNumber)))) p.push('Vehicle number');
  if (motorVehicle(vt)) {
    if (!a.hasDl) p.push('Driving licence number');
    if (!a.dlExpiry) p.push('Driving licence expiry');
    else if (a.dlExpiry < today) p.push('Driving licence has expired');
    if (!a.insuranceExpiry) p.push('Insurance expiry');
    else if (a.insuranceExpiry < today) p.push('Vehicle insurance has expired');
  }
  if (!a.bankHolder || a.bankHolder.length < 3) p.push('Account holder name');
  if (!a.hasBank) p.push('Bank account number');
  if (!a.bankIfsc || !validIfsc(a.bankIfsc)) p.push('IFSC');
  if (!a.consentAt) p.push('Rider consent');
  for (const d of requiredDocs(vt)) if (!docs.includes(d)) p.push(`Photo: ${DOC_LABEL[d]}`);
  return p;
}

export const DOC_LABEL: Record<DocKind, string> = {
  selfie: 'Rider live photo',
  rider_with_vehicle: 'Rider with vehicle (number plate visible)',
  aadhaar_front: 'Aadhaar front',
  aadhaar_back: 'Aadhaar back',
  pan: 'PAN card',
  dl_front: 'Driving licence front',
  dl_back: 'Driving licence back',
  rc: 'Vehicle RC',
  insurance: 'Vehicle insurance',
  vehicle_front: 'Vehicle front (number plate)',
  vehicle_side: 'Vehicle side',
  bank_proof: 'Cancelled cheque / passbook',
  police_verification: 'Police verification',
};

/** Days until a YYYY-MM-DD date (negative = past). */
export function daysUntil(ymd: string, today: string): number {
  return Math.round((Date.parse(`${ymd}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
}
