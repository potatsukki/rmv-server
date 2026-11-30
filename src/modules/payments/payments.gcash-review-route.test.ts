import { describe, expect, it, vi } from 'vitest';

vi.mock('./payments.service.js', () => ({}));
vi.mock('./transactions.service.js', () => ({}));
vi.mock('./gcash.service.js', () => ({}));
vi.mock('../appointments/appointments.service.js', () => ({}));

import router from './payments.routes.js';
import { Role } from '../../utils/constants.js';

type Layer = { route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: Function }> } };
const postRoutes = (router as unknown as { stack: Layer[] }).stack
  .filter((layer) => layer.route?.methods.post)
  .map((layer) => layer.route!);

function roleCheck(path: string, roles: string[]) {
  const route = postRoutes.find((item) => item.path === path)!;
  const next = vi.fn();
  // [authenticate, authorize(...), validate(...), handler]
  route.stack[1]!.handle({ user: { _id: 'u1' }, userRoles: roles }, {}, next);
  return next.mock.calls[0]?.[0];
}

// QA 2026-11-30: the Admin is the backup cashier, so both can approve or reject a GCash payment.
describe('POST /payments/gcash/:id/approve and /reject', () => {
  it.each(['/gcash/:id/approve', '/gcash/:id/reject'])('%s is open to Cashier and Admin only', (path) => {
    expect(roleCheck(path, [Role.CASHIER])).toBeUndefined();
    expect(roleCheck(path, [Role.ADMIN])).toBeUndefined();
    for (const role of [Role.SALES_STAFF, Role.CUSTOMER, Role.ENGINEER, Role.APPOINTMENT_AGENT, Role.FABRICATION_STAFF]) {
      expect(roleCheck(path, [role])).toMatchObject({ statusCode: 403 });
    }
  });
});
