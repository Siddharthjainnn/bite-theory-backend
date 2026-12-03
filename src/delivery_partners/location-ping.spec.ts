import { DeliveryPartnerService } from './delivery_partners.service';

/** The rider app's on-duty service pings every ~15s and reads the reply. */
describe('rider location ping', () => {
  function setup(active: { id: number; orderNumber: string; status: string }[], shift = 'online') {
    const saved: Record<string, unknown>[] = [];
    const repo = {
      findOne: jest.fn(async () => ({ id: 7, name: 'Ramesh' })),
      save: jest.fn(async (x: Record<string, unknown>) => { saved.push({ ...x }); return x; }),
    };
    const dataSource = {
      query: jest.fn(async (sql: string) => {
        if (sql.includes("status NOT IN ('delivered', 'cancelled')")) return active;
        if (sql.includes('SELECT shift_status')) return [{ shift_status: shift }];
        return [];
      }),
    };
    const svc = new DeliveryPartnerService(repo as never, dataSource as never);
    return { svc, repo, saved };
  }

  it('idle rider: position is not stored, reply still carries shift and orders', async () => {
    const { svc, repo } = setup([]);
    const r = await svc.updateLocation(7, 22.75, 75.89);
    expect(repo.save).not.toHaveBeenCalled();
    expect(r).toMatchObject({ stored: false, shiftStatus: 'online', activeOrders: [] });
  });

  it('rider with an order: position is stored and the order is listed', async () => {
    const order = { id: 52, orderNumber: 'BT-1052', status: 'assigned_to_delivery' };
    const { svc, saved } = setup([order]);
    const r = await svc.updateLocation(7, 22.75, 75.89);
    expect(saved[0]).toMatchObject({ currentLat: 22.75, currentLng: 75.89 });
    expect(r).toMatchObject({ stored: true, activeOrders: [order] });
  });

  it('offline rider with nothing to deliver gets shiftStatus offline (the app stops tracking)', async () => {
    const { svc } = setup([], 'offline');
    const r = await svc.updateLocation(7, 22.75, 75.89);
    expect(r).toMatchObject({ shiftStatus: 'offline', activeOrders: [] });
  });
});
