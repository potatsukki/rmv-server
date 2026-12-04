/**
 * Payment Stages chart against a REAL, throwaway MongoDB database (2026-12-04).
 *
 * Skipped unless RMV_MONGO_TEST_URI points at a local database, e.g.
 *   RMV_MONGO_TEST_URI=mongodb://127.0.0.1:27017/rmv_test_payment_stages npx vitest run payment-stages --no-file-parallelism
 * The database named in the URI is dropped before and after the run. Never point it at real data.
 */
import mongoose, { Types } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { Config, PaymentPlan, Project } from '../../models/index.js';
import { getPaymentStageReport } from './reports.service.js';

const MONGO_URI = process.env.RMV_MONGO_TEST_URI;
const NOW = new Date('2026-12-04T08:00:00.000Z');
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000);

describe.runIf(Boolean(MONGO_URI))('Payment Stages chart on a real database', () => {
  const cashierId = new Types.ObjectId();
  const customerId = new Types.ObjectId();
  const openProject = new Types.ObjectId();
  const fullProject = new Types.ObjectId();
  const cancelledProject = new Types.ObjectId();
  let testDatabaseInitialized = false;

  const stage = (stageId: string, status: string, amount: number, extra: Record<string, unknown> = {}) => ({
    stageId, label: stageId, percentage: 0, amount, status, amountPaid: 0, creditApplied: 0, remainingBalance: amount,
    activatedAt: null, remindersSent: 0, escalatedToCashier: false, ...extra,
  });

  beforeAll(async () => {
    await mongoose.connect(MONGO_URI!);
    if (!mongoose.connection.name.includes('repro') && !mongoose.connection.name.includes('test')) {
      throw new Error(`Refusing to use database "${mongoose.connection.name}": its name must contain "repro" or "test".`);
    }
    await mongoose.connection.dropDatabase();
    testDatabaseInitialized = true;

    const stamp = { createdAt: daysAgo(40), updatedAt: daysAgo(1) };
    await Project.collection.insertMany([
      { _id: openProject, projectNumber: 'PRJ-TEST-00001', title: 'Railings', customerId, status: 'fabrication', ...stamp },
      { _id: fullProject, projectNumber: 'PRJ-TEST-00002', title: 'Gate', customerId, status: 'payment_pending', ...stamp },
      { _id: cancelledProject, projectNumber: 'PRJ-TEST-00003', title: 'Kitchen', customerId, status: 'cancelled', ...stamp },
    ]);
    await PaymentPlan.collection.insertMany([
      // Installment 30-40-30: down payment paid, stage 2 due 5 days ago (overdue), stage 3 waits for fabrication.
      { projectId: openProject, totalAmount: 100_000, isPayInFull: false, createdBy: cashierId, ...stamp, stages: [
        stage('down', 'verified', 30_000, { amountPaid: 30_000, remainingBalance: 0, activatedAt: daysAgo(30) }),
        stage('second', 'pending', 40_000, { activatedAt: daysAgo(5) }),
        stage('final', 'pending', 30_000),
      ] },
      // Full payment (one item of a two-item project): proof sent, waiting for the cashier.
      { projectId: fullProject, projectItemId: new Types.ObjectId(), totalAmount: 25_000.5, isPayInFull: true, createdBy: cashierId, ...stamp, stages: [
        stage('full', 'proof_submitted', 25_000.5, { activatedAt: daysAgo(1) }),
      ] },
      // A second item's plan in the same project: one declined proof (yesterday), one partial (₱5,000 of ₱12,000 paid), one ₱0 stage.
      { projectId: fullProject, projectItemId: new Types.ObjectId(), totalAmount: 22_000, isPayInFull: false, createdBy: cashierId, ...stamp, stages: [
        stage('declined', 'declined', 10_000, { activatedAt: daysAgo(1) }),
        stage('partial', 'pending', 12_000, { amountPaid: 5000, remainingBalance: 7000, activatedAt: daysAgo(2) }),
        stage('covered', 'verified', 0, { remainingBalance: 0, activatedAt: daysAgo(2) }),
      ] },
      // Cancelled project: never on the chart.
      { projectId: cancelledProject, totalAmount: 80_000, isPayInFull: true, createdBy: cashierId, ...stamp, stages: [
        stage('cancelled', 'pending', 80_000, { activatedAt: daysAgo(20) }),
      ] },
    ]);
  }, 60_000);

  afterAll(async () => {
    if (testDatabaseInitialized) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it('puts every stage in one of the six groups, leaving out the cancelled project and the ₱0 stage', async () => {
    const report = await getPaymentStageReport({}, NOW);

    expect(report.overdueAfterDays).toBe(3);
    expect(report.stageGroups).toEqual([
      { key: 'paid', count: 1, amount: 30_000 },
      { key: 'for_verification', count: 1, amount: 25_000.5 },
      { key: 'due_now', count: 1, amount: 7000 },
      { key: 'overdue', count: 1, amount: 40_000 },
      { key: 'declined', count: 1, amount: 10_000 },
      { key: 'not_yet_due', count: 1, amount: 30_000 },
    ]);
  });

  it('adds the unpaid groups up to Amounts Receivable', async () => {
    const report = await getPaymentStageReport({}, NOW);
    const unpaid = report.stageGroups.filter((entry) => entry.key !== 'paid').reduce((sum, entry) => sum + entry.amount, 0);

    expect(report.amountsReceivable).toBe(112_000.5);
    expect(unpaid).toBeCloseTo(report.amountsReceivable, 2);
  });

  it('follows payment_reminder_grace_days from Settings', async () => {
    await Config.collection.insertOne({ key: 'payment_reminder_grace_days', value: 7, createdAt: NOW, updatedAt: NOW });
    try {
      const report = await getPaymentStageReport({}, NOW);
      const byKey = Object.fromEntries(report.stageGroups.map((entry) => [entry.key, entry]));

      expect(report.overdueAfterDays).toBe(7);
      expect(byKey.overdue).toEqual({ key: 'overdue', count: 0, amount: 0 });
      expect(byKey.due_now).toEqual({ key: 'due_now', count: 2, amount: 47_000 });
    } finally {
      await Config.collection.deleteOne({ key: 'payment_reminder_grace_days' });
    }
  });
});
