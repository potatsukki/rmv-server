/**
 * Revenue Report against a REAL, throwaway MongoDB database (2026-12-04).
 *
 * Skipped unless RMV_MONGO_TEST_URI points at a local database, e.g.
 *   RMV_MONGO_TEST_URI=mongodb://127.0.0.1:27017/rmv_test_revenue_report npx vitest run revenue-report --no-file-parallelism
 * The database named in the URI is dropped before and after the run. Never point it at real data.
 */
import mongoose, { Types } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { Appointment, AuditLog, Payment, PaymentPlan, Project, User } from '../../models/index.js';
import { getRevenueReport } from './revenue-report.service.js';
import { generateRevenueReportPdf } from '../../services/revenue-report-pdf.service.js';

const MONGO_URI = process.env.RMV_MONGO_TEST_URI;
const at = (iso: string) => new Date(iso);

describe.runIf(Boolean(MONGO_URI))('Revenue Report on a real database', () => {
  const customerId = new Types.ObjectId();
  const ocularCustomerId = new Types.ObjectId();
  const cashierId = new Types.ObjectId();
  const projectId = new Types.ObjectId();
  const bookingWithPayment = new Types.ObjectId();
  const bookingQrph = new Types.ObjectId();
  const bookingCash = new Types.ObjectId();
  const bookingPaidBefore = new Types.ObjectId();
  const bookingUnpaid = new Types.ObjectId();
  let testDatabaseInitialized = false;

  beforeAll(async () => {
    await mongoose.connect(MONGO_URI!);
    if (!mongoose.connection.name.includes('repro') && !mongoose.connection.name.includes('test')) {
      throw new Error(`Refusing to use database "${mongoose.connection.name}": its name must contain "repro" or "test".`);
    }
    await mongoose.connection.dropDatabase();
    testDatabaseInitialized = true;

    const stamp = { createdAt: at('2026-11-01T00:00:00Z'), updatedAt: at('2026-11-01T00:00:00Z') };
    await User.collection.insertMany([
      { _id: customerId, firstName: 'Lindsay', lastName: 'Tredes', email: 'lindsay@example.test', roles: ['customer'], ...stamp },
      { _id: ocularCustomerId, firstName: 'Ivy', lastName: 'Cruz', email: 'ivy@example.test', roles: ['customer'], ...stamp },
      { _id: cashierId, firstName: 'Sean Patrick', lastName: 'Reyes', email: 'cashier@example.test', roles: ['cashier'], ...stamp },
    ]);
    await Project.collection.insertOne({
      _id: projectId, projectNumber: 'PRJ-2026-00095', title: 'Railings Project', customerId, status: 'in_progress', ...stamp,
    });
    await PaymentPlan.collection.insertOne({
      projectId, totalAmount: 20_000, createdBy: cashierId, ...stamp,
      stages: [{ stageId: 'stage-down', label: 'Down Payment', percentage: 50, amount: 10_000, status: 'verified', amountPaid: 6000 }],
    });

    const payment = (extra: Record<string, unknown>) => ({
      _id: new Types.ObjectId(), customerId, projectId, method: 'cash', status: 'verified', verifiedBy: cashierId,
      createdAt: at('2026-11-28T01:00:00Z'), updatedAt: at('2026-12-04T01:00:00Z'), ...extra,
    });
    await Payment.collection.insertMany([
      // In range.
      payment({ stageId: 'stage-down', amountPaid: 6000, verifiedAt: at('2026-12-01T02:00:00.000Z'), receiptNumber: 'RMV-2026-00010' }),
      payment({ stageId: `design-fee-${projectId}`, method: 'gcash', amountPaid: 1000, verifiedAt: at('2026-11-30T16:00:00.000Z') }), // 12:00 AM Dec 1
      payment({ stageId: `revision-fee-${projectId}`, amountPaid: 500, verifiedAt: at('2026-12-04T15:59:59.999Z') }), // 11:59 PM Dec 4
      payment({
        bookingId: bookingWithPayment, projectId: undefined, customerId: ocularCustomerId, stageId: 'ocular-fee', method: 'qrph',
        amountPaid: 1500, paymentStatus: 'paid', verifiedAt: at('2026-12-02T04:00:00.000Z'),
      }),
      // Out of range, not received, or bad data.
      payment({ stageId: `revision-fee-${projectId}`, amountPaid: 700, verifiedAt: at('2026-11-30T15:59:59.999Z') }), // 11:59 PM Nov 30
      payment({ stageId: 'stage-down', amountPaid: 300, verifiedAt: at('2026-12-04T16:00:00.000Z') }), // 12:00 AM Dec 5
      payment({ stageId: 'stage-down', amountPaid: 4000, verifiedAt: at('2026-12-05T16:00:00.000Z') }), // 12:00 AM Dec 6 (bad clock): never in a Dec 5 report
      payment({ stageId: 'stage-down', method: 'gcash', amountPaid: 2000, status: 'proof_submitted', verifiedBy: undefined, createdAt: at('2026-12-02T01:00:00Z') }),
      payment({
        stageId: `design-fee-${projectId}`, amountPaid: 1500, status: 'declined', verifiedBy: undefined, rejectedBy: cashierId,
        rejectedAt: at('2026-12-02T02:00:00Z'), declineReason: 'Wrong amount',
      }),
      payment({ stageId: 'stage-down', amountPaid: 1_000_000_000, verifiedAt: at('2026-12-02T05:00:00.000Z') }),
    ]);

    const ocular = (_id: Types.ObjectId, extra: Record<string, unknown>) => ({
      _id, customerId: ocularCustomerId, type: 'ocular', date: '2026-12-05', slotCode: '09:00', status: 'confirmed',
      serviceTypes: ['railings'], ocularFeePaid: true, ...extra,
    });
    await Appointment.collection.insertMany([
      ocular(bookingWithPayment, {
        appointmentNumber: 'APT-20261202-0001', ocularFee: 1500, ocularFeePaymentMethod: 'qrph',
        createdAt: at('2026-12-02T03:00:00Z'), updatedAt: at('2026-12-02T04:00:00Z'),
      }),
      ocular(bookingQrph, {
        appointmentNumber: 'APT-20261128-0004', ocularFee: 1200, ocularFeePaymentMethod: 'qrph', ocularFeeStatus: 'verified',
        createdAt: at('2026-11-28T02:00:00Z'), updatedAt: at('2026-12-02T07:00:00Z'),
      }),
      ocular(bookingCash, {
        appointmentNumber: 'APT-20261203-0002', ocularFee: 800, ocularFeePaymentMethod: 'cash', serviceTypes: [],
        createdAt: at('2026-12-03T05:00:00Z'), updatedAt: at('2026-12-03T05:00:00Z'),
      }),
      ocular(bookingPaidBefore, {
        appointmentNumber: 'APT-20261119-0001', ocularFee: 900, ocularFeePaymentMethod: 'cash',
        createdAt: at('2026-11-19T02:00:00Z'), updatedAt: at('2026-12-02T08:00:00Z'),
      }),
      ocular(bookingUnpaid, {
        appointmentNumber: 'APT-20261202-0009', ocularFee: 1000, ocularFeePaid: false, ocularFeeStatus: 'proof_submitted',
        createdAt: at('2026-12-02T02:00:00Z'), updatedAt: at('2026-12-02T02:00:00Z'),
      }),
    ]);

    const verified = (targetId: Types.ObjectId, createdAt: string) => ({
      action: 'payment_verified', actorId: cashierId, targetType: 'appointment', targetId, createdAt: at(createdAt),
    });
    await AuditLog.collection.insertMany([
      verified(bookingPaidBefore, '2026-11-20T02:00:00Z'),
      verified(bookingWithPayment, '2026-12-02T04:00:00Z'),
      verified(bookingQrph, '2026-12-02T06:00:00Z'),
      verified(bookingQrph, '2026-12-03T06:00:00Z'),
    ]);
  }, 60_000);

  afterAll(async () => {
    if (mongoose.connection.readyState !== 1) return;
    try {
      if (testDatabaseInitialized) await mongoose.connection.dropDatabase();
    } finally {
      await mongoose.disconnect();
    }
  });

  it('Day: counts verified payments and appointment-only ocular fees by their Manila day, nothing else', async () => {
    const report = await getRevenueReport({ dateFrom: '2026-12-01', dateTo: '2026-12-04', groupBy: 'day' });
    expect(report.groups.map((group) => [
      group.label,
      group.rows.map((row) => `${row.type} ${row.amount} ${row.method}`),
      group.totals.revenue,
    ])).toEqual([
      ['Tuesday, December 1, 2026', ['design_fee 1000 gcash', 'project_payment 6000 cash'], 7000],
      ['Wednesday, December 2, 2026', ['ocular_fee 1500 qrph', 'ocular_fee 1200 qrph'], 2700],
      ['Thursday, December 3, 2026', ['ocular_fee 800 cash'], 800],
      ['Friday, December 4, 2026', ['revision_fee 500 cash'], 500],
    ]);
    expect(report.totals).toEqual({
      revenue: 11_000,
      count: 6,
      byType: { project_payment: 6000, design_fee: 1000, revision_fee: 500, ocular_fee: 3500 },
      byMethod: [
        { method: 'cash', amount: 7300, count: 3 },
        { method: 'qrph', amount: 2700, count: 2 },
        { method: 'gcash', amount: 1000, count: 1 },
      ],
    });
  });

  it('fills each row like Transaction History (OR No., customer, project, appointment)', async () => {
    const report = await getRevenueReport({ dateFrom: '2026-12-01', dateTo: '2026-12-04', groupBy: 'month' });
    const rows = report.groups.flatMap((group) => group.rows);
    expect(rows.find((row) => row.type === 'project_payment')).toMatchObject({
      source: 'payment', receiptNumber: 'RMV-2026-00010', customerName: 'Lindsay Tredes', projectNumber: 'PRJ-2026-00095',
      description: 'Down Payment — Railings Project', receivedAt: '2026-12-01T02:00:00.000Z', day: '2026-12-01',
    });
    expect(rows.filter((row) => row.type === 'ocular_fee')).toEqual([
      expect.objectContaining({ source: 'payment', appointmentNumber: 'APT-20261202-0001', customerName: 'Ivy Cruz' }),
      expect.objectContaining({
        source: 'appointment', appointmentNumber: 'APT-20261128-0004', receivedAt: '2026-12-02T06:00:00.000Z', description: 'Ocular Fee — railings',
      }),
      expect.objectContaining({ source: 'appointment', appointmentNumber: 'APT-20261203-0002', receivedAt: '2026-12-03T05:00:00.000Z' }),
    ]);
  });

  it('Week, Month and Year: one group for Dec 1-4 with the same total', async () => {
    for (const [groupBy, label] of [['week', 'Dec 1 - Dec 4, 2026'], ['month', 'December 2026'], ['year', '2026']] as const) {
      const report = await getRevenueReport({ dateFrom: '2026-12-01', dateTo: '2026-12-04', groupBy });
      expect(report.groups.map((group) => [group.label, group.totals.count, group.totals.revenue])).toEqual([[label, 6, 11_000]]);
    }
  });

  it('the day before and the day after are their own ranges', async () => {
    const before = await getRevenueReport({ dateFrom: '2026-11-30', dateTo: '2026-11-30', groupBy: 'day' });
    expect(before.totals).toMatchObject({ revenue: 700, count: 1 });
    const after = await getRevenueReport({ dateFrom: '2026-12-05', dateTo: '2026-12-05', groupBy: 'day' });
    expect(after.totals).toMatchObject({ revenue: 300, count: 1 });
    const november = await getRevenueReport({ dateFrom: '2026-11-01', dateTo: '2026-11-30', groupBy: 'month' });
    // The Nov 30 revision fee and the ocular fee paid on its appointment on Nov 20.
    expect(november.totals).toMatchObject({ revenue: 1600, count: 2 });
  });

  // 2026-12-05 spec, today fixed at Sat Dec 5, 2026 in Manila.
  const TODAY = '2026-12-05';

  it('Month to date (Dec 1-5): Daily by day with Dec 5 To Date, Monthly one December group, same Grand Total; Dec 6 never shows', async () => {
    const daily = await getRevenueReport({ dateFrom: '2026-12-01', dateTo: TODAY, groupBy: 'day' }, TODAY);
    expect(daily.groups.map((group) => [group.key, group.toDate, group.totals.revenue])).toEqual([
      ['2026-12-01', false, 7000], ['2026-12-02', false, 2700], ['2026-12-03', false, 800],
      ['2026-12-04', false, 500], ['2026-12-05', true, 300],
    ]);
    const monthly = await getRevenueReport({ dateFrom: '2026-12-01', dateTo: TODAY, groupBy: 'month' }, TODAY);
    expect(monthly.groups.map((group) => [group.label, group.dateFrom, group.dateTo, group.toDate, group.totals.count])).toEqual([
      ['December 2026', '2026-12-01', '2026-12-05', true, 7],
    ]);
    // Pending, declined, garbage-size and the 12:00 AM Dec 6 payment never count; the booking paid by a Payment counts once.
    expect([daily.totals.revenue, monthly.totals.revenue]).toEqual([11_300, 11_300]);
  });

  it('Nov 1-30 on Dec 5 is the full November (11:59:59 PM Nov 30 in, 12:00 AM Dec 1 out), as a PDF too', async () => {
    const november = await getRevenueReport({ dateFrom: '2026-11-01', dateTo: '2026-11-30', groupBy: 'month' }, TODAY);
    expect(november.groups.map((group) => [group.label, group.toDate, group.totals.revenue])).toEqual([['November 2026', false, 1600]]);
    expect(november.groups[0]!.rows.map((row) => row.receivedAt)).toEqual(['2026-11-20T02:00:00.000Z', '2026-11-30T15:59:59.999Z']);
    const pdf = await generateRevenueReportPdf({ report: november, generatedBy: { name: 'Sean Patrick Reyes', role: 'Cashier' }, generatedAt: new Date('2026-12-05T07:00:00Z') });
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  }, 30_000);

  it('a range without verified payments is P0 with no periods (the empty message shows)', async () => {
    const october = await getRevenueReport({ dateFrom: '2026-10-01', dateTo: '2026-10-31', groupBy: 'day' }, TODAY);
    expect(october).toMatchObject({ groups: [], totals: { revenue: 0, count: 0 } });
  });

  it('prints the report as a PDF', async () => {
    const report = await getRevenueReport({ dateFrom: '2026-12-01', dateTo: '2026-12-04', groupBy: 'day' });
    const pdf = await generateRevenueReportPdf({ report, generatedBy: { name: 'Sean Patrick Reyes', role: 'Cashier' }, generatedAt: new Date() });
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  }, 30_000);
});
