/**
 * Monthly Revenue / Total Payments on the dashboards = the Revenue Report's own rows for this month in
 * Manila (2026-12-05: the Reports cards did not match the Revenue Report). REAL, throwaway MongoDB.
 *
 * Skipped unless RMV_MONGO_TEST_URI points at a local database, e.g.
 *   RMV_MONGO_TEST_URI=mongodb://127.0.0.1:27017/rmv_repro_dash_revenue npx vitest run dashboard-revenue
 * The database named in the URI is dropped before and after the run. Never point it at real data.
 */
import mongoose, { Types } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { Appointment, AuditLog, Payment } from '../../models/index.js';
import { AuditAction, Role } from '../../utils/constants.js';
import { getDashboardSummary } from './reports.service.js';
import { getRevenueReport } from './revenue-report.service.js';

const MONGO_URI = process.env.RMV_MONGO_TEST_URI;

describe.runIf(Boolean(MONGO_URI))('dashboard revenue = Revenue Report, this month in Manila', () => {
  const customerId = new Types.ObjectId();
  const cashierId = new Types.ObjectId();
  let testDatabaseInitialized = false;

  beforeAll(async () => {
    await mongoose.connect(MONGO_URI!);
    if (!mongoose.connection.name.includes('repro') && !mongoose.connection.name.includes('test')) {
      throw new Error(`Refusing to use database "${mongoose.connection.name}": its name must contain "repro" or "test".`);
    }
    await mongoose.connection.dropDatabase();
    testDatabaseInitialized = true;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-05T10:00:00+08:00'));

    const payment = (verifiedAt: string, amountPaid: number, extra: Record<string, unknown> = {}) => ({
      _id: new Types.ObjectId(), customerId, projectId: new Types.ObjectId(), stageId: 'stage-1', method: 'cash',
      amountRequired: amountPaid, amountPaid, status: 'verified', paymentStatus: 'paid', verifiedAt: new Date(verifiedAt),
      verifiedBy: cashierId, createdAt: new Date(verifiedAt), updatedAt: new Date(verifiedAt), ...extra,
    });
    await Payment.collection.insertMany([
      // Dec 1, 12:19 AM Manila = Nov 30 in UTC: the old card (server-midnight month start) left it out.
      payment('2026-12-01T00:19:00+08:00', 66000),
      payment('2026-12-03T14:00:00+08:00', 1000.1, { stageId: 'design-fee-1' }),
      payment('2026-12-04T09:00:00+08:00', 0.2, { stageId: 'revision-fee-1' }),
      // Nov 30, 11:50 PM Manila: last month.
      payment('2026-11-30T23:50:00+08:00', 5000),
      // Not verified: never revenue.
      { ...payment('2026-12-02T10:00:00+08:00', 7000), status: 'proof_submitted', paymentStatus: 'unpaid' },
    ]);
    // Ocular fee paid only on the appointment (QR Ph verified in Ocular Fees), no Payment record.
    const ocularId = new Types.ObjectId();
    await Appointment.collection.insertOne({
      _id: ocularId, customerId, type: 'ocular', date: '2026-12-02', slotCode: '09:00', status: 'completed',
      ocularFee: 1500, ocularFeePaid: true, ocularFeeStatus: 'verified', ocularFeePaymentMethod: 'qrph',
      appointmentNumber: 'APT-20261202-0001', serviceTypes: ['railings'],
      createdAt: new Date('2026-11-28T09:00:00+08:00'), updatedAt: new Date('2026-12-02T11:00:00+08:00'),
    });
    await AuditLog.collection.insertOne({
      action: AuditAction.PAYMENT_VERIFIED, actorId: cashierId, targetType: 'appointment', targetId: ocularId,
      details: {}, createdAt: new Date('2026-12-02T11:00:00+08:00'),
    });
  }, 60_000);

  afterAll(async () => {
    vi.useRealTimers();
    if (mongoose.connection.readyState !== 1) return;
    if (testDatabaseInitialized) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it('counts Dec 1 from midnight Manila and the appointment-only ocular fee, like the Revenue Report', async () => {
    const report = await getRevenueReport({ dateFrom: '2026-12-01', dateTo: '2026-12-05', groupBy: 'day' });
    expect(report.totals).toMatchObject({ revenue: 68500.3, count: 4 });

    for (const roles of [[Role.CASHIER], [Role.ADMIN]]) {
      const summary = await getDashboardSummary(String(cashierId), roles);
      expect(summary).toMatchObject({ revenueThisMonth: 68500.3, paymentsThisMonth: 4, totalRevenue: 68500.3 });
    }
  });

  it('shows no company revenue to a customer', async () => {
    const summary = await getDashboardSummary(String(customerId), [Role.CUSTOMER]);
    expect(summary).toMatchObject({ revenueThisMonth: 0, paymentsThisMonth: 0 });
  });
});
