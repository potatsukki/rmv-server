import { describe, expect, it, vi } from 'vitest';

vi.mock('./appointments.service.js', () => ({}));
vi.mock('../../services/sales-notes.service.js', () => ({}));

import router from './appointments.routes.js';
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

// Ocular Fees → "Record Cash Received" (QA 2026-11-30: the Admin can record it too).
describe('POST /appointments/:id/ocular-fee', () => {
  it('is open to Cashier, Admin, Sales Staff and Appointment Agent', () => {
    for (const role of [Role.CASHIER, Role.ADMIN, Role.SALES_STAFF, Role.APPOINTMENT_AGENT]) {
      expect(roleCheck('/:id/ocular-fee', [role])).toBeUndefined();
    }
  });

  it('is closed to Customer, Engineer and Fabrication Staff', () => {
    for (const role of [Role.CUSTOMER, Role.ENGINEER, Role.FABRICATION_STAFF]) {
      expect(roleCheck('/:id/ocular-fee', [role])).toMatchObject({ statusCode: 403 });
    }
  });
});
