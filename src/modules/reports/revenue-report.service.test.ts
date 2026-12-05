import { beforeEach, describe, expect, it, vi } from 'vitest';

const models = vi.hoisted(() => ({
  paymentFind: vi.fn(),
  paymentDistinct: vi.fn(),
  appointmentFind: vi.fn(),
  auditFind: vi.fn(),
  planFind: vi.fn(),
  userFindById: vi.fn(),
}));

vi.mock('../../models/index.js', () => ({
  Payment: { find: models.paymentFind, distinct: models.paymentDistinct },
  Appointment: { find: models.appointmentFind },
  AuditLog: { find: models.auditFind },
  PaymentPlan: { find: models.planFind },
  User: { findById: models.userFindById },
}));

import { AuditAction } from '../../utils/constants.js';
import { describeReportAuthor, getRevenueReport, loadRevenueRows } from './revenue-report.service.js';

/** Chainable Mongoose query stub: populate/select/sort return itself; lean resolves the documents. */
function query(docs: unknown) {
  const chain: Record<string, unknown> = {};
  for (const method of ['populate', 'select', 'sort']) chain[method] = vi.fn(() => chain);
  chain.lean = vi.fn(async () => docs);
  return chain;
}

// Dec 1-4, 2026 in Manila time.
const DECEMBER_1_TO_4 = { $gte: new Date('2026-11-30T16:00:00.000Z'), $lte: new Date('2026-12-04T15:59:59.999Z') };
const customer = { firstName: 'Lindsay', lastName: 'Tredes' };
const project = { _id: 'project-1', title: 'Railings Project', projectNumber: 'PRJ-2026-00095', customerId: customer };

const verifiedPayments = [
  { _id: 'p-stage', projectId: project, stageId: 'stage-uuid-1', method: 'cash', amountPaid: 6000, status: 'verified',
    receiptNumber: 'RMV-2026-00010', createdAt: new Date('2026-11-28T01:00:00Z'), verifiedAt: new Date('2026-12-01T02:00:00Z') },
  // Sent on Dec 2, approved at 12:30 AM on Dec 4 (Manila): it is Dec 4 revenue.
  { _id: 'p-design', projectId: project, stageId: 'design-fee-project-1', method: 'gcash', amountPaid: 1000, status: 'verified',
    paymentStatus: 'paid', receiptNumber: 'RMV-2026-00011', createdAt: new Date('2026-12-02T01:00:00Z'), verifiedAt: new Date('2026-12-03T16:30:00Z') },
  { _id: 'p-ocular', bookingId: { _id: 'appt-paid', appointmentNumber: 'APT-20261202-0001', serviceTypes: ['kitchen_counter'] },
    customerId: { firstName: 'Amihan', lastName: 'Reyes' }, stageId: 'ocular-fee', method: 'qrph', amountPaid: 1500, status: 'verified',
    paymentStatus: 'paid', createdAt: new Date('2026-12-02T03:00:00Z'), verifiedAt: new Date('2026-12-02T04:00:00Z') },
];

// Ocular fees marked paid on the appointment itself.
const paidOnAppointment = [
  // QR Ph verified in Ocular Fees on Dec 2, booked on Nov 28: dated by its audit entry.
  { _id: 'appt-qrph', appointmentNumber: 'APT-20261128-0004', customerId: { firstName: 'Ivy', lastName: 'Cruz' }, serviceTypes: ['railings'],
    ocularFee: 1200, ocularFeePaid: true, ocularFeePaymentMethod: 'qrph', createdAt: new Date('2026-11-28T02:00:00Z') },
  // Older cash booking without an audit entry: dated by the booking.
  { _id: 'appt-cash', appointmentNumber: 'APT-20261203-0002', customerId: { firstName: 'Paolo', lastName: 'Santos' }, serviceTypes: [],
    ocularFee: 800, ocularFeePaid: true, ocularFeePaymentMethod: 'cash', createdAt: new Date('2026-12-03T05:00:00Z') },
  // Paid on Nov 20, only edited inside the range.
  { _id: 'appt-before', appointmentNumber: 'APT-20261119-0001', customerId: customer, serviceTypes: [],
    ocularFee: 900, ocularFeePaid: true, ocularFeePaymentMethod: 'cash', createdAt: new Date('2026-11-19T02:00:00Z') },
  // Already counted through its verified Payment (p-ocular).
  { _id: 'appt-paid', appointmentNumber: 'APT-20261202-0001', customerId: { firstName: 'Amihan', lastName: 'Reyes' },
    serviceTypes: ['kitchen_counter'], ocularFee: 1500, ocularFeePaid: true, ocularFeePaymentMethod: 'qrph',
    createdAt: new Date('2026-12-02T03:00:00Z') },
];

// Oldest first, as the service asks for them.
const audits = [
  { targetId: 'appt-before', createdAt: new Date('2026-11-20T02:00:00Z') },
  { targetId: 'appt-paid', createdAt: new Date('2026-12-02T04:00:00Z') },
  { targetId: 'appt-qrph', createdAt: new Date('2026-12-02T06:00:00Z') },
  { targetId: 'appt-qrph', createdAt: new Date('2026-12-03T06:00:00Z') }, // a later entry does not move it
];

const appointmentIds = ['appt-qrph', 'appt-cash', 'appt-before', 'appt-paid'];

beforeEach(() => {
  vi.clearAllMocks();
  models.paymentFind.mockImplementation(() => query(verifiedPayments));
  models.planFind.mockImplementation(() => query([{ stages: [{ stageId: 'stage-uuid-1', label: 'Down Payment' }] }]));
  models.appointmentFind.mockImplementation(() => query(paidOnAppointment));
  models.paymentDistinct.mockResolvedValue(['appt-paid']);
  models.auditFind.mockImplementation(() => query(audits));
  models.userFindById.mockImplementation(() => query({ firstName: 'Sean Patrick', lastName: 'Reyes' }));
});

describe('Revenue Report rows', () => {
  it('asks only for verified payments received on the Manila days, with the amount guard', async () => {
    await loadRevenueRows('2026-12-01', '2026-12-04');
    expect(models.paymentFind).toHaveBeenCalledWith({
      status: 'verified',
      verifiedAt: DECEMBER_1_TO_4,
      amountPaid: { $lte: 999_999_999 },
    });
    expect(models.planFind).toHaveBeenCalledWith({ projectId: { $in: ['project-1'] } });
  });

  it('dates each payment by when it was verified (Manila time), with the Transaction History details', async () => {
    const rows = await loadRevenueRows('2026-12-01', '2026-12-04');
    const byId = Object.fromEntries(rows.map((row) => [row.id, row]));
    expect(byId['p-stage']).toMatchObject({
      source: 'payment', receivedAt: '2026-12-01T02:00:00.000Z', day: '2026-12-01', receiptNumber: 'RMV-2026-00010',
      customerName: 'Lindsay Tredes', projectId: 'project-1', projectNumber: 'PRJ-2026-00095', type: 'project_payment',
      description: 'Down Payment — Railings Project', method: 'cash', amount: 6000,
    });
    expect(byId['p-design']).toMatchObject({
      receivedAt: '2026-12-03T16:30:00.000Z', day: '2026-12-04', receiptNumber: 'RMV-2026-00011',
      type: 'design_fee', description: 'Shop Drawing — Railings Project', method: 'gcash', amount: 1000,
    });
    expect(byId['p-ocular']).toMatchObject({
      day: '2026-12-02', customerName: 'Amihan Reyes', appointmentId: 'appt-paid', appointmentNumber: 'APT-20261202-0001',
      type: 'ocular_fee', description: 'Ocular Fee — kitchen counter', method: 'qrph', amount: 1500,
    });
  });

  it('adds ocular fees paid only on the appointment, dated by their first PAYMENT_VERIFIED entry or else the booking', async () => {
    const rows = await loadRevenueRows('2026-12-01', '2026-12-04');
    // appt-before was paid on Nov 20; appt-paid is already counted through its verified Payment.
    expect(rows.filter((row) => row.source === 'appointment')).toEqual([
      expect.objectContaining({
        id: 'appt-qrph', receivedAt: '2026-12-02T06:00:00.000Z', day: '2026-12-02', customerName: 'Ivy Cruz', appointmentId: 'appt-qrph',
        appointmentNumber: 'APT-20261128-0004', type: 'ocular_fee', description: 'Ocular Fee — railings', method: 'qrph', amount: 1200,
      }),
      expect.objectContaining({
        id: 'appt-cash', receivedAt: '2026-12-03T05:00:00.000Z', day: '2026-12-03', customerName: 'Paolo Santos',
        description: 'Ocular Fee', method: 'cash', amount: 800,
      }),
    ]);
    expect(models.appointmentFind).toHaveBeenCalledWith({
      type: 'ocular',
      ocularFeePaid: true,
      ocularFee: { $gt: 0, $lte: 999_999_999 },
      createdAt: { $lte: DECEMBER_1_TO_4.$lte },
      updatedAt: { $gte: DECEMBER_1_TO_4.$gte },
    });
    expect(models.paymentDistinct).toHaveBeenCalledWith('bookingId', { bookingId: { $in: appointmentIds }, status: 'verified' });
    expect(models.auditFind).toHaveBeenCalledWith({
      action: AuditAction.PAYMENT_VERIFIED, targetType: 'appointment', targetId: { $in: appointmentIds },
    });
  });

  it('skips the booking and audit lookups when no fee was paid only on an appointment', async () => {
    models.appointmentFind.mockImplementation(() => query([]));
    const rows = await loadRevenueRows('2026-12-01', '2026-12-04');
    expect(rows.map((row) => row.id)).toEqual(['p-stage', 'p-design', 'p-ocular']);
    expect(models.paymentDistinct).not.toHaveBeenCalled();
    expect(models.auditFind).not.toHaveBeenCalled();
  });
});

describe('getRevenueReport', () => {
  it('groups the payments and the appointment-only ocular fees together, with totals', async () => {
    const report = await getRevenueReport({ dateFrom: '2026-12-01', dateTo: '2026-12-04', groupBy: 'day' });
    expect(report.groups.map((group) => [group.label, group.rows.map((row) => row.id), group.totals.revenue])).toEqual([
      ['Tuesday, December 1, 2026', ['p-stage'], 6000],
      ['Wednesday, December 2, 2026', ['p-ocular', 'appt-qrph'], 2700],
      ['Thursday, December 3, 2026', ['appt-cash'], 800],
      ['Friday, December 4, 2026', ['p-design'], 1000],
    ]);
    expect(report.totals).toMatchObject({
      revenue: 10_500,
      count: 5,
      byType: { project_payment: 6000, design_fee: 1000, revision_fee: 0, ocular_fee: 3500 },
    });
  });

  it('puts the whole range in one week group', async () => {
    const report = await getRevenueReport({ dateFrom: '2026-12-01', dateTo: '2026-12-04', groupBy: 'week' });
    expect(report.groups.map((group) => [group.label, group.totals.count, group.totals.revenue])).toEqual([['Dec 1 - Dec 4, 2026', 5, 10_500]]);
  });
});

describe('describeReportAuthor', () => {
  it('names the staff member and their role for the PDF signature', async () => {
    await expect(describeReportAuthor('u1', ['cashier'])).resolves.toEqual({ name: 'Sean Patrick Reyes', role: 'Cashier' });
    await expect(describeReportAuthor('u1', ['cashier', 'admin'])).resolves.toEqual({ name: 'Sean Patrick Reyes', role: 'Admin' });
    expect(models.userFindById).toHaveBeenCalledWith('u1');
  });

  it('falls back to "RMV staff" when the account is not found', async () => {
    models.userFindById.mockImplementation(() => query(null));
    await expect(describeReportAuthor('u1', ['admin'])).resolves.toEqual({ name: 'RMV staff', role: 'Admin' });
    await expect(describeReportAuthor(undefined, [])).resolves.toEqual({ name: 'RMV staff', role: '' });
  });
});
