import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  find: vi.fn(),
  countDocuments: vi.fn(),
  skip: vi.fn(),
  limit: vi.fn(),
}));

vi.mock('../../models/index.js', () => {
  const chain = {
    populate: () => chain,
    sort: () => chain,
    skip: (n: number) => { mocks.skip(n); return chain; },
    limit: (n: number) => { mocks.limit(n); return Promise.resolve([{ _id: 'c1' }, { _id: 'c2' }]); },
  };
  return {
    CashCollection: {
      find: (filter: unknown) => { mocks.find(filter); return chain; },
      countDocuments: (filter: unknown) => {
        mocks.countDocuments(filter);
        const result = Promise.resolve(45);
        return Object.assign(result, { exec: () => result });
      },
    },
    CashDiscrepancy: {
      find: (filter: unknown) => { mocks.find(filter); return chain; },
      countDocuments: (filter: unknown) => {
        mocks.countDocuments(filter);
        const result = Promise.resolve(45);
        return Object.assign(result, { exec: () => result });
      },
    },
    Appointment: {},
    AuditLog: {},
  };
});
vi.mock('../notifications/socket.service.js', () => ({
  createAndSendNotification: vi.fn(), notifyRole: vi.fn(), emitRoleEvent: vi.fn(), emitUserEvent: vi.fn(),
}));
vi.mock('./onsite-fee.service.js', () => ({
  collectOcularFeeOnSite: vi.fn(), emitCashCollectionsChanged: vi.fn(), issueCollectionReceipt: vi.fn(),
}));

import { CashCollectionStatus, Role } from '../../utils/constants.js';
import { cashCollectionScope, countCashToReceive, countUnresolvedDiscrepancies } from './cash-scope.js';
import { listCashCollections, listDiscrepancies } from './cash.service.js';

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockClear();
});

describe('Cash Flow list (GET /cash/collections)', () => {
  it('returns the page with the full server total, so older records stay reachable', async () => {
    const result = await listCashCollections({ status: 'collected', page: '2' }, 'cashier-1', [Role.CASHIER]);
    expect(result).toEqual({ items: [{ _id: 'c1' }, { _id: 'c2' }], total: 45, page: 2, limit: 20, hasMore: true });
    expect(mocks.skip).toHaveBeenCalledWith(20);
    expect(mocks.find).toHaveBeenCalledWith({ status: 'collected' });
    expect(mocks.countDocuments).toHaveBeenCalledWith({ status: 'collected' });
  });

  it('reports the last page as having no more', async () => {
    expect((await listCashCollections({ page: '3' }, 'cashier-1', [Role.CASHIER])).hasMore).toBe(false);
  });

  it('scopes a sales staff to their own collections, even when another staff is asked for', async () => {
    await listCashCollections({ salesStaffId: 'sales-2' }, 'sales-1', [Role.SALES_STAFF]);
    expect(mocks.find).toHaveBeenCalledWith({ salesStaffId: 'sales-1' });
    expect(mocks.countDocuments).toHaveBeenCalledWith({ salesStaffId: 'sales-1' });
  });

  it('treats "all" as no status filter and rejects unknown or non-string statuses', async () => {
    await listCashCollections({ status: 'all' }, 'cashier-1', [Role.CASHIER]);
    expect(mocks.find).toHaveBeenCalledWith({});
    await expect(listCashCollections({ status: 'pending' }, 'cashier-1', [Role.CASHIER])).rejects.toThrow('Unknown cash collection status');
    await expect(listCashCollections({ status: { $ne: 'x' } as unknown as string }, 'cashier-1', [Role.CASHIER])).rejects.toThrow();
  });

  it('falls back to page 1 / 20 rows for bad numbers and caps the page size at 100', async () => {
    const result = await listCashCollections({ page: 'abc', limit: '-5' }, 'cashier-1', [Role.CASHIER]);
    expect(result).toMatchObject({ page: 1, limit: 20 });
    expect(mocks.skip).toHaveBeenCalledWith(0);
    await listCashCollections({ limit: '500' }, 'cashier-1', [Role.CASHIER]);
    expect(mocks.limit).toHaveBeenLastCalledWith(100);
  });
});

describe('Admin discrepancy review (GET /cash/discrepancies)', () => {
  it('returns the page with the full total, filtered to unresolved', async () => {
    const result = await listDiscrepancies({ resolved: 'false', page: '2' });
    expect(result).toEqual({ items: [{ _id: 'c1' }, { _id: 'c2' }], total: 45, page: 2, limit: 20, hasMore: true });
    expect(mocks.find).toHaveBeenCalledWith({ resolved: false });
    expect(mocks.skip).toHaveBeenCalledWith(20);
  });

  it('lists resolved history, or everything with "all"', async () => {
    await listDiscrepancies({ resolved: 'true' });
    expect(mocks.find).toHaveBeenLastCalledWith({ resolved: true });
    await listDiscrepancies({ resolved: 'all' });
    expect(mocks.find).toHaveBeenLastCalledWith({});
    await listDiscrepancies({});
    expect(mocks.find).toHaveBeenLastCalledWith({});
  });

  it('rejects an unknown resolved value', async () => {
    await expect(listDiscrepancies({ resolved: 'maybe' })).rejects.toThrow('resolved must be true, false or all');
  });

  it('dashboard count uses the same unresolved filter', async () => {
    expect(await countUnresolvedDiscrepancies()).toBe(45);
    expect(mocks.countDocuments).toHaveBeenLastCalledWith({ resolved: false });
  });
});

describe('dashboard Cash to Receive / Pending Turnover count', () => {
  it('counts collected records only, in the same scope as the list', async () => {
    expect(await countCashToReceive('cashier-1', [Role.CASHIER])).toBe(45);
    expect(mocks.countDocuments).toHaveBeenLastCalledWith({ status: CashCollectionStatus.COLLECTED });
    await countCashToReceive('sales-1', [Role.SALES_STAFF]);
    expect(mocks.countDocuments).toHaveBeenLastCalledWith({ salesStaffId: 'sales-1', status: CashCollectionStatus.COLLECTED });
  });

  it('gives a sales staff who is also cashier or admin the full view', () => {
    expect(cashCollectionScope('u1', [Role.SALES_STAFF])).toEqual({ salesStaffId: 'u1' });
    expect(cashCollectionScope('u1', [Role.SALES_STAFF, Role.CASHIER])).toEqual({});
    expect(cashCollectionScope('u1', [Role.SALES_STAFF, Role.ADMIN])).toEqual({});
    expect(cashCollectionScope('u1', [Role.CASHIER])).toEqual({});
  });
});
