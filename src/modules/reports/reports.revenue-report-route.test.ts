import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getRevenueReport: vi.fn(),
  describeReportAuthor: vi.fn(),
  generateRevenueReportPdf: vi.fn(),
}));

vi.mock('./reports.service.js', () => ({}));
vi.mock('./revenue-report.service.js', () => ({
  getRevenueReport: mocks.getRevenueReport,
  describeReportAuthor: mocks.describeReportAuthor,
}));
vi.mock('../../services/revenue-report-pdf.service.js', () => ({ generateRevenueReportPdf: mocks.generateRevenueReportPdf }));
vi.mock('../config/config.service.js', () => ({ getConfigValue: vi.fn() }));

import router from './reports.routes.js';
import { Role } from '../../utils/constants.js';

type Layer = { route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: Function }> } };
const getRoutes = (router as unknown as { stack: Layer[] }).stack
  .filter((layer) => layer.route?.methods.get)
  .map((layer) => layer.route!);
const route = (path: string) => getRoutes.find((item) => item.path === path)!;
const PATHS = ['/revenue-report', '/revenue-report/pdf'];

// [authenticate, authorize(...), validate(...), handler]
function roleCheck(path: string, roles: string[]) {
  const next = vi.fn();
  route(path).stack[1]!.handle({ user: { _id: 'u1' }, userRoles: roles }, {}, next);
  return next.mock.calls[0]?.[0];
}

async function runHandler(path: string, req: Record<string, unknown>) {
  const headers: Record<string, string> = {};
  const res = {
    headers,
    json: vi.fn(),
    send: vi.fn(),
    setHeader: vi.fn((name: string, value: string) => { headers[name] = value; }),
  };
  const next = vi.fn();
  route(path).stack[3]!.handle(req, res, next);
  await vi.waitFor(() => expect(res.json.mock.calls.length + res.send.mock.calls.length + next.mock.calls.length).toBeGreaterThan(0));
  return { res, next };
}

const report = { dateFrom: '2026-12-01', dateTo: '2026-12-04', groupBy: 'week', groups: [], rowCount: 0, rowLimitReached: false };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getRevenueReport.mockResolvedValue(report);
  mocks.describeReportAuthor.mockResolvedValue({ name: 'Sean Patrick Reyes', role: 'Cashier' });
  mocks.generateRevenueReportPdf.mockResolvedValue(Buffer.from('%PDF-1.3 test'));
});

// User decision 2026-12-04: the Revenue Report is for the Admin and the Cashier only.
describe('GET /reports/revenue-report and /reports/revenue-report/pdf', () => {
  it.each(PATHS)('%s is open to Admin and Cashier only', (path) => {
    expect(route(path).stack).toHaveLength(4);
    expect(roleCheck(path, [Role.ADMIN])).toBeUndefined();
    expect(roleCheck(path, [Role.CASHIER])).toBeUndefined();
    for (const role of [Role.SALES_STAFF, Role.CUSTOMER, Role.ENGINEER, Role.APPOINTMENT_AGENT, Role.FABRICATION_STAFF]) {
      expect(roleCheck(path, [role])).toMatchObject({ statusCode: 403 });
    }
  });

  it.each(PATHS)('%s turns away a From date after the To date', (path) => {
    const next = vi.fn();
    route(path).stack[2]!.handle({ query: { dateFrom: '2026-12-05', dateTo: '2026-12-04', groupBy: 'day' } }, {}, next);
    expect(next.mock.calls[0]?.[0]).toMatchObject({ statusCode: 400 });
  });

  it('sends the overview as JSON (Group By starts at Day)', async () => {
    const { res } = await runHandler('/revenue-report', { query: { dateFrom: '2026-12-01', dateTo: '2026-12-04' } });
    expect(mocks.getRevenueReport).toHaveBeenCalledWith({ dateFrom: '2026-12-01', dateTo: '2026-12-04', groupBy: 'day' });
    expect(res.json).toHaveBeenCalledWith({ success: true, data: report });
  });

  it('sends the PDF as a download named after the range, signed by the staff member', async () => {
    const { res } = await runHandler('/revenue-report/pdf', {
      query: { dateFrom: '2026-12-01', dateTo: '2026-12-04', groupBy: 'week' },
      userId: 'u1',
      userRoles: [Role.CASHIER],
    });
    expect(mocks.getRevenueReport).toHaveBeenCalledWith({ dateFrom: '2026-12-01', dateTo: '2026-12-04', groupBy: 'week' });
    expect(mocks.describeReportAuthor).toHaveBeenCalledWith('u1', [Role.CASHIER]);
    expect(mocks.generateRevenueReportPdf).toHaveBeenCalledWith({
      report, generatedBy: { name: 'Sean Patrick Reyes', role: 'Cashier' }, generatedAt: expect.any(Date),
    });
    expect(res.headers).toEqual({
      'Content-Type': 'application/pdf',
      'Content-Disposition': 'attachment; filename="RMV-Revenue-Report_2026-12-01_to_2026-12-04_by-week.pdf"',
      'Cache-Control': 'no-store',
    });
    expect(res.send).toHaveBeenCalledWith(Buffer.from('%PDF-1.3 test'));
  });

  it.each(PATHS)('%s turns away a To date after today (Manila)', (path) => {
    const next = vi.fn();
    route(path).stack[2]!.handle({ query: { dateFrom: '2026-12-01', dateTo: '2999-01-01', groupBy: 'day' } }, {}, next);
    expect(next.mock.calls[0]?.[0]).toMatchObject({ statusCode: 400 });
  });

  it('passes a failed report on to the error handler', async () => {
    mocks.getRevenueReport.mockRejectedValue(new Error('database down'));
    const { res, next } = await runHandler('/revenue-report/pdf', { query: { dateFrom: '2026-12-01', dateTo: '2026-12-04' }, userRoles: [] });
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: 'database down' }));
    expect(res.send).not.toHaveBeenCalled();
  });
});
