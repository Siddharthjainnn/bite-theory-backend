import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { OrdersService } from './orders.service';
import { alertLine } from '../notify/notify.config';

/** Rider Accept / Reject: who may answer, and what a reject undoes. */
describe('rider accept / reject', () => {
  function setup(order: Record<string, unknown>) {
    const sql: string[] = [];
    const history: Record<string, unknown>[] = [];
    const repo = { findOne: jest.fn(async () => order) };
    const historyRepo = {
      create: (x: Record<string, unknown>) => x,
      save: jest.fn(async (x: Record<string, unknown>) => { history.push(x); return x; }),
    };
    const dataSource = {
      query: jest.fn(async (q: string) => {
        sql.push(q.replace(/\s+/g, ' ').trim());
        if (q.includes('SELECT name FROM delivery_partners')) return [{ name: 'Ramesh' }];
        if (q.includes('SELECT status FROM orders')) return [{ status: 'food_ready' }];
        return [];
      }),
    };
    const notify = { riderRejected: jest.fn(async () => 1) };
    const svc = new OrdersService(
      repo as never, historyRepo as never, dataSource as never,
      {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
      {} as never, {} as never, notify as never,
    );
    // findOne goes through the repo; keep the test independent of its query shape
    (svc as unknown as { findOne: (id: number) => Promise<unknown> }).findOne = async () => order;
    return { svc, sql, history, notify };
  }

  const mine = { id: 52, orderNumber: 'BT-1052', status: 'assigned_to_delivery', deliveryPartnerId: 7, riderAcceptedAt: null };

  it('another rider cannot accept or reject', async () => {
    const { svc } = setup(mine);
    await expect(svc.riderAccept(52, 8)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.riderReject(52, 8, 'x')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('accept records the time once', async () => {
    const { svc, sql, history } = setup(mine);
    await expect(svc.riderAccept(52, 7)).resolves.toMatchObject({ accepted: true });
    expect(sql.some((q) => q.startsWith('UPDATE orders SET rider_accepted_at = now()'))).toBe(true);
    expect(history[0]).toMatchObject({ note: 'Rider accepted the order' });
  });

  it('reject before pickup hands the order back and alerts the kitchen', async () => {
    const { svc, sql, history, notify } = setup(mine);
    await expect(svc.riderReject(52, 7, '  bike   puncture ')).resolves.toMatchObject({ rejected: true });
    const upd = sql.find((q) => q.startsWith('UPDATE orders SET delivery_partner_id = NULL'));
    expect(upd).toContain("WHEN status = 'assigned_to_delivery' THEN 'food_ready'");
    expect(history[0]).toMatchObject({ note: 'Ramesh rejected: bike puncture', status: 'food_ready' });
    expect(notify.riderRejected).toHaveBeenCalledWith(52, 'BT-1052', 'Ramesh', 'bike puncture');
  });

  it('reject after pickup is refused', async () => {
    const { svc } = setup({ ...mine, status: 'out_for_delivery' });
    await expect(svc.riderReject(52, 7)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('kitchen alert wording', () => {
    expect(alertLine('rider_rejected', { rider: 'Ramesh', reason: 'bike puncture' }))
      .toBe('Ramesh rejected it (bike puncture), assign another rider or book a Porter');
    expect(alertLine('rider_rejected', { rider: 'Ramesh' }))
      .toBe('Ramesh rejected it, assign another rider or book a Porter');
  });
});
