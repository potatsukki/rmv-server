import { describe, expect, it, vi } from 'vitest';

vi.mock('./visit-reports.service.js', () => ({}));

import router from './visit-reports.routes.js';

type Layer = { route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: Function }> } };
const getRoutes = (router as unknown as { stack: Layer[] }).stack
  .filter((layer) => layer.route?.methods.get)
  .map((layer) => layer.route!);

function roleCheck(path: string, roles: string[]) {
  const route = getRoutes.find((item) => item.path === path)!;
  const next = vi.fn();
  // [authenticate, authorize(...), handler]
  route.stack[1]!.handle({ user: { _id: 'u1' }, userRoles: roles }, {}, next);
  return next.mock.calls[0]?.[0];
}

describe('GET /visit-reports/pending (My Pending Reports)', () => {
  it('is matched before /:id', () => {
    const paths = getRoutes.map((route) => route.path);
    expect(paths.indexOf('/pending')).toBeGreaterThanOrEqual(0);
    expect(paths.indexOf('/pending')).toBeLessThan(paths.indexOf('/:id'));
  });

  it('is for Sales Staff only', () => {
    expect(roleCheck('/pending', ['sales_staff'])).toBeUndefined();
    for (const role of ['admin', 'engineer', 'fabrication_staff', 'customer', 'cashier']) {
      expect(roleCheck('/pending', [role])).toMatchObject({ statusCode: 403 });
    }
  });
});
