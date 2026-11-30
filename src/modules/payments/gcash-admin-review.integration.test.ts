/**
 * The Admin as the backup cashier (QA 2026-11-30), against a REAL, throwaway MongoDB database:
 * the admin approves or rejects a customer's GCash ocular fee and records cash at the office,
 * and a cashier and an admin acting on the same payment never pay it twice.
 *
 * Skipped unless RMV_MONGO_TEST_URI points at a local database, e.g.
 *   RMV_MONGO_TEST_URI=mongodb://127.0.0.1:27017/rmv_repro_gcash_admin npx vitest run gcash-admin-review
 * The database named in the URI is dropped before and after the run. Never point it at real data.
 * With other real-DB test files, run them one at a time (--no-file-parallelism): they share the database.
 */
import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const stubAll = vi.hoisted(() => (module: Record<string, unknown>) => Object.fromEntries(
  Object.entries(module).map(([key, value]) => [key, typeof value === 'function' ? vi.fn() : value]),
));

vi.mock('../notifications/socket.service.js', async (importOriginal) => stubAll(await importOriginal()));
vi.mock('../notifications/email.service.js', async (importOriginal) => stubAll(await importOriginal()));
vi.mock('../../utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
// Receipt PDFs are generated for real; only the file storage upload is stubbed.
vi.mock('../../config/r2.js', () => ({ r2Client: { send: vi.fn(async () => ({})) } }));
// RMV's GCash account, as the admin sets it in Settings.
vi.mock('../config/config.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/config.service.js')>();
  return {
    ...actual,
    getConfigValue: vi.fn(async (key: string, fallback: unknown) => (key === 'gcash_payment'
      ? { accountName: 'RMV Stainless Steel', accountNumber: '09171234567', qrCodeKey: '' }
      : actual.getConfigValue(key, fallback))),
  };
});

import { Appointment, Payment, SlotLock, User } from '../../models/index.js';
import { AppointmentStatus, AppointmentType, PaymentMethod, Role } from '../../utils/constants.js';
import { reviewGcash, submitGcash } from './gcash.service.js';
import { recordOcularFee } from '../appointments/appointments.service.js';

const MONGO_URI = process.env.RMV_MONGO_TEST_URI;

async function createUser(email: string, roles: Role[]) {
  return User.create({ email, firstName: email.split('@')[0], lastName: 'Test', roles, isActive: true });
}

describe.runIf(Boolean(MONGO_URI))('Admin approves GCash payments and records cash, like a cashier (real database)', () => {
  let customerId: string;
  let salesId: string;
  let cashierId: string;
  let adminId: string;

  beforeAll(async () => {
    await mongoose.connect(MONGO_URI!);
    if (!mongoose.connection.name.includes('repro') && !mongoose.connection.name.includes('test')) {
      throw new Error(`Refusing to use database "${mongoose.connection.name}": its name must contain "repro" or "test".`);
    }
    await mongoose.connection.dropDatabase();
    for (const model of [User, Appointment, Payment, SlotLock]) await model.syncIndexes();
  }, 60_000);

  afterAll(async () => {
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
    }
  });

  beforeEach(async () => {
    await Promise.all(Object.values(mongoose.connection.collections).map((collection) => collection.deleteMany({})));
    customerId = String((await createUser('customer01@example.test', [Role.CUSTOMER]))._id);
    salesId = String((await createUser('salesstaff01@example.test', [Role.SALES_STAFF]))._id);
    cashierId = String((await createUser('cashier01@example.test', [Role.CASHIER]))._id);
    adminId = String((await createUser('admin01@example.test', [Role.ADMIN]))._id);
  });

  /** A confirmed ocular visit whose ₱4,660 fee is unpaid (Ocular Fees tab: "Awaiting Payment"). */
  async function awaitingPayment() {
    return Appointment.create({
      customerId,
      type: AppointmentType.OCULAR,
      date: '2026-12-05',
      slotCode: '10:00',
      status: AppointmentStatus.CONFIRMED,
      salesStaffId: salesId,
      bookedBy: salesId,
      serviceTypes: ['railings'],
      formattedAddress: 'Tagulod, Candaba, Pampanga',
      customerLocation: { lat: 15.09, lng: 120.83 },
      ocularFee: 4660,
      ocularFeeStatus: 'pending',
      ocularFeeNonRefundableAckAt: new Date(),
      paymentStatus: 'unpaid',
      bookingStatus: 'pending_payment',
    });
  }

  /** The customer paid by GCash; it waits in Cashier Queue → GCash Payment Verification. */
  async function gcashWaiting() {
    const booking = await awaitingPayment();
    const payment = await submitGcash({ bookingId: String(booking._id), referenceNumber: '0965843265489', acknowledgeNonRefundable: true }, customerId);
    return { booking, paymentId: String(payment._id) };
  }

  const receipts = () => Payment.countDocuments({ receiptNumber: { $exists: true } });

  it('the admin approves a GCash payment: paid, verified by the admin, one official receipt', async () => {
    const { booking, paymentId } = await gcashWaiting();

    const approved = await reviewGcash(paymentId, adminId, [Role.ADMIN], 'paid');

    expect(String(approved.verifiedBy)).toBe(adminId);
    const saved = await Payment.findById(paymentId).lean();
    expect(saved).toMatchObject({ paymentStatus: 'paid', status: 'verified', amountPaid: 4660 });
    expect(saved?.receiptNumber).toBeTruthy();
    expect(saved?.evidenceTrail.at(-1)).toMatchObject({ note: 'Approved by admin' });
    const visit = await Appointment.findById(booking._id).lean();
    expect(visit).toMatchObject({ ocularFeePaid: true, ocularFeeStatus: 'verified', paymentStatus: 'paid', bookingStatus: 'confirmed' });
    expect(String(visit?.ocularFeeVerifiedBy)).toBe(adminId);
    expect(await receipts()).toBe(1);
  });

  it('the admin rejects a GCash payment with a reason, and the customer can send a corrected one', async () => {
    const { booking, paymentId } = await gcashWaiting();

    await reviewGcash(paymentId, adminId, [Role.ADMIN], 'rejected', 'Incorrect amount');

    const saved = await Payment.findById(paymentId).lean();
    expect(saved).toMatchObject({ paymentStatus: 'rejected', rejectionReason: 'Incorrect amount' });
    expect(String(saved?.rejectedBy)).toBe(adminId);
    expect(saved?.receiptNumber).toBeUndefined();
    const visit = await Appointment.findById(booking._id).lean();
    expect(visit).toMatchObject({ ocularFeePaid: false, ocularFeeStatus: 'declined', paymentStatus: 'rejected' });

    const corrected = await submitGcash({ bookingId: String(booking._id), referenceNumber: '0965843265490', acknowledgeNonRefundable: true }, customerId);
    expect(corrected.paymentStatus).toBe('pending_verification');
  });

  it('a stale screen cannot review twice: the cashier approves first, then the admin gets "already been reviewed"', async () => {
    const { paymentId } = await gcashWaiting();

    await reviewGcash(paymentId, cashierId, [Role.CASHIER], 'paid');
    await expect(reviewGcash(paymentId, adminId, [Role.ADMIN], 'paid')).rejects.toThrow('already been reviewed');
    await expect(reviewGcash(paymentId, adminId, [Role.ADMIN], 'rejected', 'Payment not found')).rejects.toThrow('already been reviewed');

    const saved = await Payment.findById(paymentId).lean();
    expect(saved?.paymentStatus).toBe('paid');
    expect(String(saved?.verifiedBy)).toBe(cashierId);
    expect(await receipts()).toBe(1);
  });

  it('a cashier and an admin approving at the same moment: exactly one wins, one paid payment, one receipt', async () => {
    const { booking, paymentId } = await gcashWaiting();

    const results = await Promise.allSettled([
      reviewGcash(paymentId, cashierId, [Role.CASHIER], 'paid'),
      reviewGcash(paymentId, adminId, [Role.ADMIN], 'paid'),
    ]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const loser = results.find((result) => result.status === 'rejected') as PromiseRejectedResult;
    expect(String(loser.reason?.message)).toMatch(/already been reviewed|already paid/);
    expect(await Payment.countDocuments({ bookingId: booking._id, paymentStatus: 'paid' })).toBe(1);
    expect(await receipts()).toBe(1);
  });

  it('the admin records cash received at the office: paid, recorded by the admin, one receipt', async () => {
    const booking = await awaitingPayment();

    await recordOcularFee(String(booking._id), { paymentMethod: PaymentMethod.CASH } as never, adminId, [Role.ADMIN]);

    const visit = await Appointment.findById(booking._id).lean();
    expect(visit).toMatchObject({ ocularFeePaid: true, ocularFeeStatus: 'verified', paymentStatus: 'paid', ocularFeePaymentMethod: 'cash' });
    const payments = await Payment.find({ bookingId: booking._id }).lean();
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({ method: 'cash', paymentStatus: 'paid', amountPaid: 4660 });
    expect(String(payments[0]!.verifiedBy)).toBe(adminId);
    expect(payments[0]!.receiptNumber).toBeTruthy();
  });

  it('a cashier and an admin recording the same cash at the same moment: paid once, one cash record, one receipt', async () => {
    const booking = await awaitingPayment();

    const results = await Promise.allSettled([
      recordOcularFee(String(booking._id), { paymentMethod: PaymentMethod.CASH } as never, cashierId, [Role.CASHIER]),
      recordOcularFee(String(booking._id), { paymentMethod: PaymentMethod.CASH } as never, adminId, [Role.ADMIN]),
    ]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const payments = await Payment.find({ bookingId: booking._id }).lean();
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({ method: 'cash', paymentStatus: 'paid', amountPaid: 4660 });
    expect(await receipts()).toBe(1);
  });

  it('sales staff still cannot record cash on a booking with a payment status', async () => {
    const booking = await awaitingPayment();

    await expect(recordOcularFee(String(booking._id), { paymentMethod: PaymentMethod.CASH } as never, salesId, [Role.SALES_STAFF]))
      .rejects.toThrow('Only a cashier or admin');
    expect(await Payment.countDocuments({ bookingId: booking._id })).toBe(0);
  });
});
