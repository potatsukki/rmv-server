/**
 * Dashboard "Cash to Receive" / "Pending Turnover" and the Cash Flow list, against a REAL, throwaway
 * MongoDB database (2026-11-29). Cash a sales staff collected on site stays CashCollection "collected"
 * until the cashier receives it, even though the customer's payment is already verified (Paid). The
 * dashboard count and the Cash Flow "To Receive" filter must show the same records and total.
 *
 * Skipped unless RMV_MONGO_TEST_URI points at a local database, e.g.
 *   RMV_MONGO_TEST_URI=mongodb://127.0.0.1:27017/rmv_repro_cash_turnover npx vitest run cash-turnover.integration
 * The database named in the URI is dropped before and after the run. Never point it at real data.
 * With other real-DB test files, run them one at a time (--no-file-parallelism): they share the database.
 */
import mongoose, { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const stubAll = vi.hoisted(() => (module: Record<string, unknown>) => Object.fromEntries(
  Object.entries(module).map(([key, value]) => [key, typeof value === 'function' ? vi.fn() : value]),
));

vi.mock('../notifications/socket.service.js', async (importOriginal) => stubAll(await importOriginal()));
vi.mock('../notifications/email.service.js', async (importOriginal) => stubAll(await importOriginal()));
vi.mock('../../utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../../config/r2.js', () => ({ r2Client: { send: vi.fn(async () => ({})) } }));

import {
  Appointment, CashCollection, CashDiscrepancy, Payment, Project, User,
} from '../../models/index.js';
import {
  AppointmentStatus, AppointmentType, CashCollectionStatus, PaymentMethod, PaymentStageStatus, Role,
} from '../../utils/constants.js';
import { emitRoleEvent, emitUserEvent } from '../notifications/socket.service.js';
import { collectOcularFeeOnSite } from './onsite-fee.service.js';
import { listCashCollections, listDiscrepancies, receiveCash, resolveDiscrepancy } from './cash.service.js';
import { getDashboardSummary } from '../reports/reports.service.js';

const MONGO_URI = process.env.RMV_MONGO_TEST_URI;

async function createUser(email: string, roles: Role[]) {
  return User.create({ email, firstName: email.split('@')[0], lastName: 'Test', roles, isActive: true });
}

describe.runIf(Boolean(MONGO_URI))('cash to receive: dashboard count = Cash Flow list (real database)', () => {
  let customerId: string;
  let salesA: string;
  let salesB: string;
  let cashierId: string;
  let adminId: string;

  beforeAll(async () => {
    await mongoose.connect(MONGO_URI!);
    if (!mongoose.connection.name.includes('repro') && !mongoose.connection.name.includes('test')) {
      throw new Error(`Refusing to use database "${mongoose.connection.name}": its name must contain "repro" or "test".`);
    }
    await mongoose.connection.dropDatabase();
    for (const model of [User, Appointment, Project, Payment, CashCollection]) await model.syncIndexes();
  }, 60_000);

  afterAll(async () => {
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
    }
  });

  beforeEach(async () => {
    vi.mocked(emitRoleEvent).mockClear();
    vi.mocked(emitUserEvent).mockClear();
    await Promise.all(Object.values(mongoose.connection.collections).map((collection) => collection.deleteMany({})));
    customerId = String((await createUser('customer01@example.test', [Role.CUSTOMER]))._id);
    salesA = String((await createUser('salesstaff01@example.test', [Role.SALES_STAFF]))._id);
    salesB = String((await createUser('salesstaff02@example.test', [Role.SALES_STAFF]))._id);
    cashierId = String((await createUser('cashier01@example.test', [Role.CASHIER]))._id);
    adminId = String((await createUser('admin01@example.test', [Role.ADMIN]))._id);
  });

  /** An outside-NCR ocular visit in progress where the customer chose "Cash / Pay On-site". */
  async function ocularInProgress(salesStaffId: string) {
    const ocular = await Appointment.create({
      customerId,
      type: AppointmentType.OCULAR,
      date: '2026-11-26',
      slotCode: '10:00',
      status: AppointmentStatus.IN_PROGRESS,
      salesStaffId,
      bookedBy: salesStaffId,
      serviceTypes: ['railings'],
      formattedAddress: 'Calamba, Laguna',
      customerLocation: { lat: 14.21, lng: 121.16 },
      ocularFee: 650,
      ocularFeeBreakdown: {
        label: 'Outside NCR', baseFee: 350, baseCoveredKm: 6, perKmRate: 60,
        additionalDistanceKm: 5, additionalFee: 300, total: 650, isWithinNCR: false,
      },
      ocularFeeStatus: 'cash_pending',
      ocularFeePaymentMethod: PaymentMethod.CASH,
      ocularFeeNonRefundableAckAt: new Date(),
      paymentStatus: 'unpaid',
      bookingStatus: 'pending_payment',
    });
    await Payment.create({
      bookingId: ocular._id, customerId, stageId: `ocular-${ocular._id}`, method: PaymentMethod.CASH,
      amountRequired: 650, amountPaid: 0, status: PaymentStageStatus.PENDING, paymentStatus: 'unpaid',
    });
    return ocular;
  }

  async function collectOcular(salesStaffId: string) {
    const ocular = await ocularInProgress(salesStaffId);
    return (await collectOcularFeeOnSite(String(ocular._id), salesStaffId, {})).collection;
  }

  async function collectDesign(salesStaffId: string) {
    const ocular = await ocularInProgress(salesStaffId);
    await collectOcularFeeOnSite(String(ocular._id), salesStaffId, {});
    await Appointment.updateOne({ _id: ocular._id }, { $set: { status: AppointmentStatus.COMPLETED } });
    const project = await Project.create({
      projectNumber: `PRJ-2026-${String(Math.floor(Math.random() * 90000) + 10000)}`, customerId, salesStaffId,
      title: 'Terrace railing', serviceType: 'railings', ocularAppointmentId: ocular._id,
      designFee: { amount: 1000, status: 'verified', paidAt: new Date(), method: 'cash' },
    });
    // Historical money already collected before design work moved into costing.
    const payment = await Payment.create({ projectId: project._id, customerId, stageId: `design-fee-${project._id}`,
      method: PaymentMethod.CASH, amountRequired: 1000, amountPaid: 1000, status: PaymentStageStatus.VERIFIED, paymentStatus: 'paid' });
    return CashCollection.create({ appointmentId: ocular._id, salesStaffId, customerId, projectId: project._id,
      paymentId: payment._id, feeType: 'design_fee', amountCollected: 1000, status: CashCollectionStatus.COLLECTED });
  }

  async function cardCount(userId: string, roles: Role[]) {
    return (await getDashboardSummary(userId, roles)).cashToReceive;
  }

  async function toReceiveTotal(userId: string, roles: Role[]) {
    return (await listCashCollections({ status: CashCollectionStatus.COLLECTED }, userId, roles)).total;
  }

  it('counts a verified (Paid) ocular fee whose cash is still with the sales staff', async () => {
    const collection = await collectOcular(salesA);
    const ocular = await Appointment.findById(collection.appointmentId).lean();
    // The customer's payment is already verified; only the turnover is pending.
    expect(ocular).toMatchObject({ ocularFeePaid: true, ocularFeeStatus: 'verified', paymentStatus: 'paid' });
    expect(collection.status).toBe(CashCollectionStatus.COLLECTED);

    expect(await cardCount(cashierId, [Role.CASHIER])).toBe(1);
    expect(await cardCount(adminId, [Role.ADMIN])).toBe(1);
    expect(await cardCount(salesA, [Role.SALES_STAFF])).toBe(1);
  });

  it('counts a collected design fee as its own record (records, not pesos)', async () => {
    await collectDesign(salesA); // ocular 650 + design 1000 -> two collected records
    const list = await listCashCollections({ status: CashCollectionStatus.COLLECTED }, cashierId, [Role.CASHIER]);
    expect(list.items.map((c) => c.feeType).sort()).toEqual(['design_fee', 'ocular_fee']);
    expect(await cardCount(cashierId, [Role.CASHIER])).toBe(2);
  });

  it('excludes received cash; a discrepancy leaves the count but stays listed for the admin', async () => {
    const exact = await collectOcular(salesA);
    const short = await collectOcular(salesA);
    await collectOcular(salesA);
    expect(await cardCount(cashierId, [Role.CASHIER])).toBe(3);

    await receiveCash(String(exact._id), { amountReceived: 650 }, cashierId);
    expect(await cardCount(cashierId, [Role.CASHIER])).toBe(2);

    const { discrepancy } = await receiveCash(String(short._id), { amountReceived: 600 }, cashierId);
    expect(await cardCount(cashierId, [Role.CASHIER])).toBe(1);
    const discrepancies = await listCashCollections({ status: CashCollectionStatus.DISCREPANCY }, adminId, [Role.ADMIN]);
    expect(discrepancies.items.map((c) => String(c._id))).toEqual([String(short._id)]);

    await resolveDiscrepancy(String(discrepancy!._id), { resolutionNotes: 'Counted again' }, adminId);
    expect(await cardCount(cashierId, [Role.CASHIER])).toBe(1);
    const received = await listCashCollections({ status: CashCollectionStatus.RECEIVED }, cashierId, [Role.CASHIER]);
    expect(received.total).toBe(2);
    expect(await CashDiscrepancy.countDocuments({ resolved: true })).toBe(1);
  });

  it("never counts or lists another sales staff's collections", async () => {
    await collectOcular(salesA);
    await collectOcular(salesB);
    await collectOcular(salesB);

    expect(await cardCount(salesA, [Role.SALES_STAFF])).toBe(1);
    expect(await cardCount(salesB, [Role.SALES_STAFF])).toBe(2);
    expect(await cardCount(cashierId, [Role.CASHIER])).toBe(3);

    const asA = await listCashCollections({}, salesA, [Role.SALES_STAFF]);
    expect(asA.total).toBe(1);
    expect(asA.items.every((c) => String((c.salesStaffId as unknown as { _id: unknown })._id) === salesA)).toBe(true);
    // Asking for another staff member's records still returns only their own.
    const probe = await listCashCollections({ salesStaffId: salesB, status: CashCollectionStatus.COLLECTED }, salesA, [Role.SALES_STAFF]);
    expect(probe.total).toBe(1);
    expect(probe.items.every((c) => String((c.salesStaffId as unknown as { _id: unknown })._id) === salesA)).toBe(true);
  });

  it('dashboard count equals the filtered Cash Flow total for every role', async () => {
    await collectDesign(salesA);
    await collectOcular(salesB);
    const received = await collectOcular(salesB);
    await receiveCash(String(received._id), { amountReceived: 650 }, cashierId);

    for (const [userId, roles, expected] of [
      [cashierId, [Role.CASHIER], 3],
      [adminId, [Role.ADMIN], 3],
      [salesA, [Role.SALES_STAFF], 2],
      [salesB, [Role.SALES_STAFF], 1],
    ] as const) {
      const card = await cardCount(userId, [...roles]);
      expect(card).toBe(expected);
      expect(await toReceiveTotal(userId, [...roles])).toBe(card);
    }
  });

  it('keeps more than 20 records reachable, including the oldest pending turnover', async () => {
    const base = Date.UTC(2026, 9, 1);
    const docs = Array.from({ length: 25 }, (_, i) => ({
      appointmentId: new Types.ObjectId(),
      salesStaffId: new Types.ObjectId(salesA),
      customerId: new Types.ObjectId(customerId),
      feeType: i % 2 ? 'design_fee' : 'ocular_fee',
      amountCollected: 100 + i,
      status: CashCollectionStatus.COLLECTED,
      createdAt: new Date(base + i * 86_400_000), // i = 0 is the oldest
      updatedAt: new Date(base + i * 86_400_000),
    }));
    await CashCollection.collection.insertMany(docs);
    await CashCollection.collection.insertMany(Array.from({ length: 22 }, (_, i) => ({
      ...docs[0], _id: new Types.ObjectId(), appointmentId: new Types.ObjectId(), status: CashCollectionStatus.RECEIVED,
      createdAt: new Date(base - (i + 1) * 86_400_000),
    })));

    const first = await listCashCollections({ status: CashCollectionStatus.COLLECTED }, cashierId, [Role.CASHIER]);
    expect(first).toMatchObject({ total: 25, page: 1, limit: 20, hasMore: true });
    expect(first.items).toHaveLength(20);

    const second = await listCashCollections({ status: CashCollectionStatus.COLLECTED, page: '2' }, cashierId, [Role.CASHIER]);
    expect(second).toMatchObject({ total: 25, page: 2, hasMore: false });
    expect(second.items.map((c) => c.amountCollected)).toEqual([104, 103, 102, 101, 100]); // the 5 oldest, newest first
    expect(await cardCount(cashierId, [Role.CASHIER])).toBe(25);

    const history = await listCashCollections({ status: CashCollectionStatus.RECEIVED, page: '2' }, cashierId, [Role.CASHIER]);
    expect(history).toMatchObject({ total: 22, hasMore: false });
    expect(history.items).toHaveLength(2);
    expect((await listCashCollections({ status: 'all' }, cashierId, [Role.CASHIER])).total).toBe(47);
  });

  it('admin Discrepancies to Review equals the Unresolved list total, pages past 20 and drops after Resolve', async () => {
    const short = await collectOcular(salesA);
    const { discrepancy } = await receiveCash(String(short._id), { amountReceived: 500 }, cashierId);
    const base = Date.UTC(2026, 9, 1);
    await CashDiscrepancy.collection.insertMany(Array.from({ length: 22 }, (_, i) => ({
      cashCollectionId: new Types.ObjectId(), appointmentId: new Types.ObjectId(),
      salesStaffId: new Types.ObjectId(salesB), cashierId: new Types.ObjectId(cashierId),
      amountCollected: 1000, amountReceived: 900 - i, difference: 100 + i, resolved: i >= 20,
      createdAt: new Date(base + i * 86_400_000), updatedAt: new Date(base + i * 86_400_000),
    })));

    const admin = await getDashboardSummary(adminId, [Role.ADMIN]);
    const unresolved = await listDiscrepancies({ resolved: 'false' });
    expect(admin.discrepanciesToReview).toBe(21);
    expect(unresolved).toMatchObject({ total: 21, hasMore: true });
    expect(unresolved.items).toHaveLength(20);
    // The oldest unresolved one is on page 2.
    const page2 = await listDiscrepancies({ resolved: 'false', page: '2' });
    expect(page2.items.map((d) => d.difference)).toEqual([100]);
    // Only the admin gets this card.
    expect((await getDashboardSummary(cashierId, [Role.CASHIER])).discrepanciesToReview).toBe(0);
    expect((await getDashboardSummary(salesA, [Role.SALES_STAFF])).discrepanciesToReview).toBe(0);

    await resolveDiscrepancy(String(discrepancy!._id), { resolutionNotes: 'Short 150, deducted' }, adminId);
    expect((await getDashboardSummary(adminId, [Role.ADMIN])).discrepanciesToReview).toBe(20);
    expect((await listDiscrepancies({ resolved: 'false' })).total).toBe(20);
    expect((await listDiscrepancies({ resolved: 'true' })).total).toBe(3);
    expect((await listDiscrepancies({})).total).toBe(23);
  });

  it('pushes cash:updated to cashiers, admins and the collector after collect, receive and resolve', async () => {
    const expectPushed = (salesStaffId: string) => {
      expect(emitRoleEvent).toHaveBeenCalledWith(Role.CASHIER, 'cash:updated', {});
      expect(emitRoleEvent).toHaveBeenCalledWith(Role.ADMIN, 'cash:updated', {});
      expect(emitUserEvent).toHaveBeenCalledWith(salesStaffId, 'cash:updated', {});
      vi.mocked(emitRoleEvent).mockClear();
      vi.mocked(emitUserEvent).mockClear();
    };

    const collection = await collectOcular(salesA);
    expectPushed(salesA);
    const design = await collectDesign(salesB);
    expectPushed(salesB);
    expect(await cardCount(cashierId, [Role.CASHIER])).toBe(3);

    await receiveCash(String(collection._id), { amountReceived: 650 }, cashierId);
    expectPushed(salesA);
    expect(await cardCount(cashierId, [Role.CASHIER])).toBe(2);

    const { discrepancy } = await receiveCash(String(design._id), { amountReceived: 900 }, cashierId);
    expectPushed(salesB);
    await resolveDiscrepancy(String(discrepancy!._id), { resolutionNotes: 'Short 100, refunded' }, adminId);
    expectPushed(salesB);
    expect(await cardCount(cashierId, [Role.CASHIER])).toBe(1);
  });
});
