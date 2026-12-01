/**
 * POST /payments/gcash/reference-check over real HTTP: the live "already used?" check the customer's
 * GCash form runs after OCR fills the reference or the customer types it (2026-12-01).
 * Only authentication is replaced (a test header names the roles); routing, role checks,
 * validation, rate limiting and error responses are the real ones.
 */
import express from 'express';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const service = vi.hoisted(() => ({ check: vi.fn() }));

vi.mock('../../middleware/auth.js', async () => {
  const { AppError } = await import('../../utils/appError.js');
  return {
    authenticate: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
      const roles = req.header('x-test-roles');
      if (!roles) { next(AppError.unauthorized('Access token required')); return; }
      req.userId = req.header('x-test-user') || '111111111111111111111111';
      req.user = { _id: req.userId } as never;
      req.userRoles = roles.split(',') as never;
      next();
    },
  };
});
vi.mock('./payments.service.js', () => ({}));
vi.mock('./transactions.service.js', () => ({}));
vi.mock('../appointments/appointments.service.js', () => ({}));
vi.mock('./gcash.service.js', () => ({ checkGcashReference: service.check }));

import router from './payments.routes.js';
import { errorHandler } from '../../middleware/errorHandler.js';
import { GCASH_REFERENCE_CHECKS_PER_MINUTE, gcashReferenceCheckKey } from '../../middleware/rateLimiter.js';
import { Role } from '../../utils/constants.js';

let server: Server;
let base = '';

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/payments', router);
  app.use(errorHandler);
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => { server.close(() => resolve()); }));
beforeEach(() => {
  service.check.mockReset();
  service.check.mockResolvedValue({ available: true });
});

function check(body: unknown, roles?: string, userId?: string) {
  return fetch(`${base}/payments/gcash/reference-check`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(roles ? { 'x-test-roles': roles } : {}), ...(userId ? { 'x-test-user': userId } : {}) },
    body: JSON.stringify(body),
  });
}

describe('POST /payments/gcash/reference-check', () => {
  it('lets the customer check a reference, normalized like the submit ("9046 938 268510")', async () => {
    const response = await check({ referenceNumber: '9046 938 268510' }, Role.CUSTOMER);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({ success: true, data: { available: true } });
    expect(Object.keys(body.data)).toEqual(['available']);
    expect(service.check).toHaveBeenCalledWith('9046938268510');
  });

  it('reports a used reference as unavailable, with no details of the other payment', async () => {
    service.check.mockResolvedValue({ available: false });
    const response = await check({ referenceNumber: '9046938268510' }, Role.CUSTOMER);
    expect(await response.json()).toEqual({ success: true, data: { available: false } });
  });

  it.each([Role.CASHIER, Role.ADMIN, Role.SALES_STAFF, Role.ENGINEER, Role.APPOINTMENT_AGENT, Role.FABRICATION_STAFF])(
    'is closed to %s (only the paying customer checks before submitting)', async (role) => {
      const response = await check({ referenceNumber: '9046938268510' }, role);
      expect(response.status).toBe(403);
      expect(service.check).not.toHaveBeenCalled();
    },
  );

  it('needs a signed-in user', async () => {
    const response = await check({ referenceNumber: '9046938268510' });
    expect(response.status).toBe(401);
    expect(service.check).not.toHaveBeenCalled();
  });

  it.each([[''], ['904693826851'], ['90469382685100'], ['ABCD938268510'], [undefined]])(
    'refuses an invalid reference %j before any lookup', async (referenceNumber) => {
      const response = await check({ referenceNumber }, Role.CUSTOMER);
      expect(response.status).toBe(400);
      expect(service.check).not.toHaveBeenCalled();
    },
  );

});

// QA 2026-12-01 (MEDIUM): the limit used the IP address, so customer A's checks gave customer B on
// the same Wi-Fi/NAT a 429 on B's FIRST check, which blocks B's payment. Real limiter, real HTTP; every
// request here comes from the same IP (127.0.0.1).
describe('POST /payments/gcash/reference-check rate limit (per signed-in customer)', () => {
  const customerA = 'aaaaaaaaaaaaaaaaaaaaaaaa';
  const customerB = 'bbbbbbbbbbbbbbbbbbbbbbbb';
  const valid = { referenceNumber: '9046938268510' };

  afterEach(() => {
    vi.useRealTimers();
  });

  it('a customer who uses up their own budget is limited, other customers on the SAME IP are not', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T09:00:00.000Z'));

    for (let index = 0; index < GCASH_REFERENCE_CHECKS_PER_MINUTE; index += 1) {
      expect((await check(valid, Role.CUSTOMER, customerA)).status).toBe(200);
    }
    const limited = await check(valid, Role.CUSTOMER, customerA);
    expect(limited.status).toBe(429);
    expect((await limited.json()).error.code).toBe('RATE_LIMITED');
    // The same customer stays limited for the rest of the minute.
    vi.setSystemTime(new Date('2026-12-01T09:00:45.000Z'));
    expect((await check(valid, Role.CUSTOMER, customerA)).status).toBe(429);
    expect(service.check).toHaveBeenCalledTimes(GCASH_REFERENCE_CHECKS_PER_MINUTE);

    // Customer B on the same IP still has a full budget of their own.
    for (let index = 0; index < GCASH_REFERENCE_CHECKS_PER_MINUTE; index += 1) {
      expect((await check(valid, Role.CUSTOMER, customerB)).status).toBe(200);
    }
    expect((await check(valid, Role.CUSTOMER, customerB)).status).toBe(429);

    // Unauthenticated and non-customer requests are still refused (not counted, not 429).
    expect((await check(valid)).status).toBe(401);
    expect((await check(valid, Role.CASHIER, customerA)).status).toBe(403);
    expect((await check(valid, Role.ADMIN, 'cccccccccccccccccccccccc')).status).toBe(403);

    // After the window resets, customer A's Retry works again (the form's Retry button re-sends the check).
    vi.setSystemTime(new Date('2026-12-01T09:01:01.000Z'));
    const retried = await check(valid, Role.CUSTOMER, customerA);
    expect(retried.status).toBe(200);
    expect(await retried.json()).toEqual({ success: true, data: { available: true } });
  });

  it('keys the budget by customer ID (IP only as a fallback before authentication)', () => {
    expect(gcashReferenceCheckKey({ userId: customerA, ip: '203.0.113.7' } as never)).toBe(`customer:${customerA}`);
    expect(gcashReferenceCheckKey({ userId: customerB, ip: '203.0.113.7' } as never)).toBe(`customer:${customerB}`);
    expect(gcashReferenceCheckKey({ ip: '203.0.113.7' } as never)).toBe('ip:203.0.113.7');
  });
});
