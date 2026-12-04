import { OrdersService } from './orders.service';

describe('free-delivery threshold by distance', () => {
  const t = (above: number, km: number | null) => OrdersService.freeDeliveryThreshold({ freeDeliveryAbove: above }, km);
  it('first band is the admin setting the storefront advertises', () => {
    expect(t(299, 1.5)).toBe(299);
    expect(t(299, 3)).toBe(399);
    expect(t(299, 5.2)).toBe(499);
  });
  it('unknown distance uses the setting; unset falls back to ₹250', () => {
    expect(t(299, null)).toBe(299);
    expect(t(0, 1)).toBe(250);
  });
});
