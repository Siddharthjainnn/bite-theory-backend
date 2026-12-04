import {
  ageOn, daysUntil, motorVehicle, normMobile, requiredDocs, submitProblems, validAadhaar, validDl,
  validIfsc, validPan, validVehicleNo, verhoeffOk,
} from './onboarding.algo';
import { blindIndex, imageType, open, openText, seal, sealText } from './doc-crypto';

describe('field checks', () => {
  it('Aadhaar: 12 digits, Verhoeff', () => {
    expect(verhoeffOk('2363')).toBe(true);           // classic Verhoeff example
    expect(validAadhaar('234123412346')).toBe(true);  // passes the checksum
    expect(validAadhaar('234123412345')).toBe(false); // last digit wrong
    expect(validAadhaar('123412341234')).toBe(false); // can't start with 1
  });
  it('PAN, DL, vehicle, IFSC', () => {
    expect(validPan('ABCDE1234F')).toBe(true);
    expect(validPan('ABCD1234F')).toBe(false);
    expect(validDl('MP0920150012345')).toBe(true);
    expect(validDl('MP09')).toBe(false);
    expect(validVehicleNo('MP09AB1234')).toBe(true);
    expect(validVehicleNo('MP091234')).toBe(true);
    expect(validVehicleNo('22BH1234AA')).toBe(true);
    expect(validVehicleNo('MP09AB12')).toBe(false);
    expect(validIfsc('SBIN0001234')).toBe(true);
    expect(validIfsc('SBIN1001234')).toBe(false);
  });
  it('mobiles', () => {
    expect(normMobile('+91 98765-43210')).toBe('9876543210');
    expect(normMobile('09876543210')).toBe('9876543210');
    expect(normMobile('1234567890')).toBe('');
  });
  it('age and dates', () => {
    expect(ageOn('2008-12-05', '2026-12-04')).toBe(17);
    expect(ageOn('2008-12-04', '2026-12-04')).toBe(18);
    expect(daysUntil('2026-12-14', '2026-12-04')).toBe(10);
  });
});

describe('required documents', () => {
  it('motor vehicles need DL, RC, insurance; cycles do not', () => {
    expect(motorVehicle('bike')).toBe(true);
    expect(requiredDocs('bike')).toEqual(expect.arrayContaining(['dl_front', 'dl_back', 'rc', 'insurance']));
    expect(requiredDocs('bicycle')).not.toContain('dl_front');
    expect(requiredDocs('ev_lowspeed')).not.toContain('rc');
  });
});

describe('submit checklist', () => {
  const full = {
    fullName: 'Ramesh Verma', dob: '1998-05-10', mobile: '9876543210', altMobile: '9876500000',
    currentAddress: '12, Scheme 54, Vijay Nagar', currentPincode: '452010', permanentAddress: '12, Scheme 54, Vijay Nagar',
    emergencyName: 'Sita Verma', emergencyRelation: 'Mother', emergencyMobile: '9123456789',
    aadhaarLast4: '2346', vehicleType: 'bike', vehicleNumber: 'MP09AB1234', hasDl: true, dlExpiry: '2030-01-01',
    insuranceExpiry: '2027-06-01', bankHolder: 'Ramesh Verma', hasBank: true, bankIfsc: 'SBIN0001234',
    consentAt: '2026-12-04T05:00:00Z',
  };
  const docs = requiredDocs('bike');
  it('complete application has no problems', () => {
    expect(submitProblems(full, docs, '2026-12-04')).toEqual([]);
  });
  it('catches the classic mistakes', () => {
    const p = submitProblems({ ...full, altMobile: full.mobile, emergencyMobile: full.mobile, dlExpiry: '2025-01-01', dob: '2010-01-01' },
      docs.filter((d) => d !== 'selfie'), '2026-12-04');
    expect(p).toEqual(expect.arrayContaining([
      'Alternate mobile must be different', 'Emergency number must be someone else\'s',
      'Driving licence has expired', 'Rider must be at least 18', 'Photo: Rider live photo',
    ]));
  });
});

describe('encryption', () => {
  beforeAll(() => { process.env.RIDER_DOC_KEY = Buffer.alloc(32, 7).toString('base64'); });
  it('round-trips and is bound to its document (AAD)', () => {
    const s = seal(Buffer.from('jpeg bytes'), 'app:1:selfie');
    expect(open(s, 'app:1:selfie').toString()).toBe('jpeg bytes');
    expect(() => open(s, 'app:2:selfie')).toThrow();
  });
  it('tampering is detected', () => {
    const s = seal(Buffer.from('jpeg bytes'), 'x');
    s.data[0] ^= 1;
    expect(() => open(s, 'x')).toThrow();
  });
  it('text fields and blind index', () => {
    const v = sealText('123456789012', 'app:1:bank');
    expect(v).not.toContain('123456789012');
    expect(openText(v, 'app:1:bank')).toBe('123456789012');
    expect(blindIndex('bank', 'SBIN0001234:1234')).toBe(blindIndex('bank', 'SBIN0001234:1234'));
    expect(blindIndex('bank', 'a')).not.toBe(blindIndex('dl', 'a'));
  });
  it('image magic numbers', () => {
    expect(imageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(imageType(Buffer.from('<svg>'))).toBeNull();
  });
});
