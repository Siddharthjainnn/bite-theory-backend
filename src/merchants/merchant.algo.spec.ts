import {
  apiStatus, codeFrom, eventForStatus, isPrivateAddress, istRange, looksLikeApiKey, newApiKey, normPhone10,
  passwordProblem, quoteFee, retryDelaySec, sha256, signWebhook, statementTotals, validLatLng, verifyWebhook,
  webhookUrlProblem, MerchantRate,
} from './merchant.algo';

const RATE: MerchantRate = {
  baseFee: 49, baseKm: 2, perKmFee: 12, maxKm: 10, codEnabled: true, codFeePct: 1, codMax: 2000, gstPct: 18,
};

describe('quoteFee', () => {
  it('charges the base fee inside the base distance', () => {
    const q = quoteFee(RATE, 1.4);
    expect(q).toMatchObject({ distanceKm: 1.4, deliveryFee: 49, codFee: 0, fee: 49, gst: 8.82, total: 57.82, deliverable: true });
  });
  it('adds per-km after the base distance', () => {
    expect(quoteFee(RATE, 4.5).deliveryFee).toBe(79); // 49 + 2.5 × 12
  });
  it('adds the COD fee on the cash amount', () => {
    const q = quoteFee(RATE, 3, 850);
    expect(q.codFee).toBe(9); // 1% of 850, rounded
    expect(q.fee).toBe(61 + 9);
  });
  it('refuses too far, COD off, cash too high', () => {
    expect(quoteFee(RATE, 10.6).reason).toBe('too_far');
    expect(quoteFee({ ...RATE, codEnabled: false }, 2, 100).reason).toBe('cod_off');
    expect(quoteFee(RATE, 2, 2500).reason).toBe('cod_too_high');
    expect(quoteFee({ ...RATE, maxKm: 0 }, 40).deliverable).toBe(true);
  });
});

describe('input checks', () => {
  it('normalises Indian mobiles', () => {
    expect(normPhone10('+91 98765 43210')).toBe('9876543210');
    expect(normPhone10('09876543210')).toBe('9876543210');
    expect(normPhone10('12345')).toBeNull();
    expect(normPhone10('5876543210')).toBeNull();
  });
  it('accepts only points in India', () => {
    expect(validLatLng(22.72, 75.86)).toBe(true);
    expect(validLatLng(0, 0)).toBe(false);
    expect(validLatLng('x', 75)).toBe(false);
  });
  it('makes short codes', () => {
    expect(codeFrom('Spice Box Kitchen')).toBe('SPICEBOX');
    expect(codeFrom('Q')).toBe('QME');
  });
  it('checks passwords', () => {
    expect(passwordProblem('short1')).toMatch(/8/);
    expect(passwordProblem('longpassword')).toMatch(/letters and numbers/);
    expect(passwordProblem('kitchen2026')).toBeNull();
  });
});

describe('API keys', () => {
  it('stores only a hash and recognises the format', () => {
    const k = newApiKey('live');
    expect(looksLikeApiKey(k.key)).toBe(true);
    expect(k.key.startsWith('btm_live_')).toBe(true);
    expect(k.hash).toBe(sha256(k.key));
    expect(k.prefix).toBe(k.key.slice(0, 13));
    expect(looksLikeApiKey('btm_live_short')).toBe(false);
    expect(newApiKey('test').key.startsWith('btm_test_')).toBe(true);
  });
});

describe('webhooks', () => {
  it('signs and verifies, and rejects tampering or old timestamps', () => {
    const body = '{"event":"delivery.delivered"}';
    const now = Date.now();
    const ts = Math.floor(now / 1000);
    const h = signWebhook('whsec_x', ts, body);
    expect(verifyWebhook('whsec_x', h, body, now)).toBe(true);
    expect(verifyWebhook('whsec_x', h, body + ' ', now)).toBe(false);
    expect(verifyWebhook('whsec_y', h, body, now)).toBe(false);
    expect(verifyWebhook('whsec_x', h, body, now + 10 * 60_000)).toBe(false);
  });
  it('backs off, then gives up', () => {
    expect(retryDelaySec(1)).toBe(30);
    expect(retryDelaySec(8)).toBe(12 * 3600);
    expect(retryDelaySec(9)).toBeNull();
  });
  it('refuses private addresses', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', '::ffff:10.0.0.1']) {
      expect(isPrivateAddress(ip)).toBe(true);
    }
    expect(isPrivateAddress('8.8.8.8')).toBe(false);
    expect(isPrivateAddress('2606:4700::1111')).toBe(false);
  });
  it('checks webhook URLs', () => {
    expect(webhookUrlProblem('https://kitchen.example.com/hooks/bt')).toBeNull();
    expect(webhookUrlProblem('http://kitchen.example.com/x')).toMatch(/https/);
    expect(webhookUrlProblem('https://localhost/x')).toMatch(/public/);
    expect(webhookUrlProblem('https://169.254.169.254/latest')).toMatch(/public/);
    expect(webhookUrlProblem('https://user:pw@example.com/')).toMatch(/password/);
    expect(webhookUrlProblem('https://example.com:22/')).toMatch(/port/);
    expect(webhookUrlProblem('nope')).toMatch(/https/);
  });
});

describe('status the merchant sees', () => {
  it('maps our statuses', () => {
    expect(apiStatus({ status: 'preparing_food' })).toBe('searching_rider');
    expect(apiStatus({ status: 'food_ready', delivery_partner_id: 3 })).toBe('rider_assigned');
    expect(apiStatus({ status: 'food_ready', delivery_partner_id: 3, rider_at_store_at: new Date() })).toBe('at_pickup');
    expect(apiStatus({ status: 'assigned_to_delivery' })).toBe('rider_assigned');
    expect(apiStatus({ status: 'out_for_delivery', delivery_partner_id: 3 })).toBe('picked_up');
    expect(apiStatus({ status: 'arriving_soon', delivery_partner_id: 3, rider_at_customer_at: new Date() })).toBe('at_drop');
    expect(apiStatus({ status: 'delivered' })).toBe('delivered');
    expect(apiStatus({ status: 'cancelled' })).toBe('cancelled');
  });
  it('raises events for the moments that matter', () => {
    expect(eventForStatus('out_for_delivery')).toBe('delivery.picked_up');
    expect(eventForStatus('delivered')).toBe('delivery.delivered');
    expect(eventForStatus('preparing_food')).toBeNull();
  });
});

describe('statements', () => {
  it('nets cash collected against fees and GST', () => {
    const t = statementTotals([
      { status: 'delivered', fee: 49, codFee: 0, cancelFee: 0, codCollected: 0 },
      { status: 'delivered', fee: 73, codFee: 5, cancelFee: 0, codCollected: 500 },
      { status: 'cancelled', fee: 61, codFee: 0, cancelFee: 20, codCollected: 0 },
    ], 18);
    expect(t).toMatchObject({ deliveries: 2, cancelled: 1, deliveryFees: 122, codFees: 5, cancelFees: 20, fees: 147, gst: 26.46, codCollected: 500 });
    expect(t.net).toBe(326.54); // we pay the kitchen
  });
  it('is negative when the kitchen owes us', () => {
    expect(statementTotals([{ status: 'delivered', fee: 49, codFee: 0, cancelFee: 0, codCollected: 0 }], 18).net).toBe(-57.82);
  });
  it('turns India dates into instants', () => {
    const [a, z] = istRange('2026-12-01', '2026-12-01');
    expect(a.toISOString()).toBe('2026-11-30T18:30:00.000Z');
    expect(z.toISOString()).toBe('2026-12-01T18:30:00.000Z');
    expect(() => istRange('2026-12-02', '2026-12-01')).toThrow();
  });
});
