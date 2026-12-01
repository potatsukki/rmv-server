/**
 * The live GCash reference check (2026-12-01) against a REAL, throwaway MongoDB database: it uses the
 * same "already used" rule as the final submit, across customers and statuses, treats spaced and
 * unspaced references alike, and two customers submitting the same reference at the same moment
 * never both get a payment waiting for the cashier.
 *
 * GCash submit uses transactions, so the URI must point at a replica set, e.g. a throwaway one:
 *   RMV_MONGO_TEST_URI='mongodb://127.0.0.1:27018/rmv_repro_gcash_ref?directConnection=true' npx vitest run gcash-reference-check
 * The database named in the URI is dropped before and after the run. Never point it at real data:
 * `createDisposableDatabase` refuses (before connecting, and without deleting anything) unless the URI is a
 * local mongodb:// host with a database named rmv_repro_<name> or rmv_test_<name>.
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
vi.mock('../../config/r2.js', () => ({ r2Client: { send: vi.fn(async () => ({})) } }));
// The uploaded receipt screenshot exists in storage (the storage check itself is not under test).
vi.mock('../uploads/upload.service.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../uploads/upload.service.js')>(),
  validatePaymentImage: vi.fn(async () => true),
}));
vi.mock('../config/config.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/config.service.js')>();
  return {
    ...actual,
    getConfigValue: vi.fn(async (key: string, fallback: unknown) => (key === 'gcash_payment'
      ? { accountName: 'RMV Stainless Steel', accountNumber: '09171234567', qrCodeKey: '' }
      : actual.getConfigValue(key, fallback))),
  };
});

import { Appointment, AuditLog, Payment, PaymentPlan, Project, SlotLock, User } from '../../models/index.js';
import { AppointmentStatus, AppointmentType, PaymentStageStatus, ProjectStatus, Role } from '../../utils/constants.js';
import { checkGcashReference, reviewGcash, submitGcash } from './gcash.service.js';
import { getMyPaymentHistory } from './payments.service.js';
import { createDisposableDatabase, mongooseDisposableDriver } from '../../utils/disposableTestDatabase.js';

const MONGO_URI = process.env.RMV_MONGO_TEST_URI;
const DUPLICATE = 'This GCash reference number has already been used. Please check your payment details.';

async function createUser(email: string, roles: Role[]) {
  return User.create({ email, firstName: email.split('@')[0], lastName: 'Test', roles, isActive: true });
}

describe.runIf(Boolean(MONGO_URI))('GCash reference: the live check uses the submit rule (real database)', () => {
  let customerA: string;
  let customerB: string;
  let salesId: string;
  let cashierId: string;
  let projectCount = 0;

  // Every destructive step below goes through this guard (QA 2026-12-01: cleanup used to drop
  // whatever database was connected, even one the setup had just refused).
  const database = createDisposableDatabase(MONGO_URI, mongooseDisposableDriver(mongoose));

  beforeAll(async () => {
    await database.setup();
    await database.whenSafe(async () => {
      for (const model of [User, Appointment, Payment, PaymentPlan, Project, SlotLock, AuditLog]) await model.syncIndexes();
    });
  }, 60_000);

  afterAll(() => database.teardown());

  beforeEach(async () => {
    await database.clearCollections();
    customerA = String((await createUser('customer-a@example.test', [Role.CUSTOMER]))._id);
    customerB = String((await createUser('customer-b@example.test', [Role.CUSTOMER]))._id);
    salesId = String((await createUser('sales@example.test', [Role.SALES_STAFF]))._id);
    cashierId = String((await createUser('cashier@example.test', [Role.CASHIER]))._id);
  });

  /** A customer's confirmed ocular visit with an unpaid ₱4,660 fee. */
  async function ocularBooking(customerId: string) {
    const booking = await Appointment.create({
      customerId, type: AppointmentType.OCULAR, date: '2026-12-05', slotCode: '10:00',
      status: AppointmentStatus.CONFIRMED, salesStaffId: salesId, bookedBy: salesId, serviceTypes: ['railings'],
      formattedAddress: 'Tagulod, Candaba, Pampanga', customerLocation: { lat: 15.09, lng: 120.83 },
      ocularFee: 4660, ocularFeeStatus: 'pending', ocularFeeNonRefundableAckAt: new Date(),
      paymentStatus: 'unpaid', bookingStatus: 'pending_payment',
    });
    return String(booking._id);
  }

  /** A customer's project with one unpaid ₱66,000 full-payment stage (Payments → Pay Now). */
  async function projectStage(customerId: string) {
    projectCount += 1;
    const project = await Project.create({
      title: 'Kitchen counter', projectNumber: `PRJ-2026-${String(projectCount).padStart(5, '0')}`, serviceType: 'kitchen',
      customerId, salesStaffId: salesId, status: ProjectStatus.PAYMENT_PENDING,
    });
    const stageId = `full-${projectCount}`;
    await PaymentPlan.create({
      projectId: project._id, totalAmount: 66000, createdBy: cashierId,
      stages: [{ stageId, label: 'Full Payment', percentage: 100, amount: 66000, remainingBalance: 66000, activatedAt: new Date() }],
    });
    return stageId;
  }

  async function stageOf(stageId: string) {
    const plan = await PaymentPlan.findOne({ 'stages.stageId': stageId }).lean();
    return plan!.stages.find((stage) => stage.stageId === stageId)!;
  }

  it('an unused reference is available, typed with or without spaces', async () => {
    await expect(checkGcashReference('9046 938 268510')).resolves.toEqual({ available: true });
    await expect(checkGcashReference('9046938268510')).resolves.toEqual({ available: true });
  });

  it("a reference pending for ANOTHER customer is unavailable, and the answer carries no details", async () => {
    const bookingId = await ocularBooking(customerA);
    await submitGcash({ bookingId, referenceNumber: '9046 938 268510', acknowledgeNonRefundable: true, proofKey: `payment-proofs/${customerA}/receipt.jpg` }, customerA);
    const stored = await Payment.findOne({ customerId: customerA }).lean();
    expect(stored).toMatchObject({ referenceNumber: '9046938268510', gcashReferenceNumber: '9046938268510', paymentStatus: 'pending_verification' });
    for (const spelling of ['9046938268510', '9046 938 268510']) {
      const result = await checkGcashReference(spelling);
      expect(result).toEqual({ available: false });
      expect(Object.keys(result)).toEqual(['available']);
    }
  });

  it('a reference on a payment the cashier REJECTED still counts as used', async () => {
    const bookingId = await ocularBooking(customerA);
    const payment = await submitGcash({ bookingId, referenceNumber: '3333444555666', acknowledgeNonRefundable: true }, customerA);
    await reviewGcash(String(payment._id), cashierId, [Role.CASHIER], 'rejected', 'Payment not found');
    expect((await Payment.findById(payment._id).lean())?.paymentStatus).toBe('rejected');
    await expect(checkGcashReference('3333 444 555666')).resolves.toEqual({ available: false });
  });

  it('customer B submitting the same reference with spaces is refused and kept as a flagged duplicate', async () => {
    const bookingId = await ocularBooking(customerA);
    await submitGcash({ bookingId, referenceNumber: '9046938268510', acknowledgeNonRefundable: true }, customerA);
    const stageId = await projectStage(customerB);
    await expect(submitGcash({ stageId, referenceNumber: '9046 938 268510' }, customerB)).rejects.toMatchObject({ statusCode: 409, message: DUPLICATE });
    const flagged = await Payment.findOne({ customerId: customerB }).lean();
    expect(flagged).toMatchObject({ referenceNumber: '9046938268510', duplicateReference: true, paymentStatus: 'rejected', rejectionSource: 'system' });
    expect(flagged?.gcashReferenceNumber).toBeUndefined();
    expect(await stageOf(stageId)).toMatchObject({ amountPaid: 0, remainingBalance: 66000 });
  });

  it('two customers submitting the same new reference at the same moment: exactly one waits for the cashier', async () => {
    for (let round = 0; round < 3; round += 1) {
      const reference = `11112223334${String(40 + round)}`;
      const bookingId = await ocularBooking(customerA);
      const stageId = await projectStage(customerB);
      const results = await Promise.allSettled([
        submitGcash({ bookingId, referenceNumber: `${reference.slice(0, 4)} ${reference.slice(4, 7)} ${reference.slice(7)}`, acknowledgeNonRefundable: true }, customerA),
        submitGcash({ stageId, referenceNumber: reference }, customerB),
      ]);
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      const refused = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
      expect(refused).toHaveLength(1);
      expect(refused[0]!.reason).toMatchObject({ statusCode: 409 });
      const attempts = await Payment.find({ referenceNumber: reference }).lean();
      expect(attempts).toHaveLength(2);
      expect(attempts.filter((attempt) => attempt.paymentStatus === 'pending_verification')).toHaveLength(1);
      expect(attempts.filter((attempt) => attempt.duplicateReference)).toHaveLength(1);
      expect(await Payment.countDocuments({ gcashReferenceNumber: reference })).toBe(1);
      await expect(checkGcashReference(reference)).resolves.toEqual({ available: false });
    }
  });

  it('a successful submission stays Pending Verification and leaves the balance alone until the cashier approves', async () => {
    const stageId = await projectStage(customerB);
    const proofKey = `payment-proofs/${customerB}/receipt.png`;
    const payment = await submitGcash({ stageId, referenceNumber: '2222 333 444555', proofKey }, customerB);
    expect(payment).toMatchObject({ paymentStatus: 'pending_verification', referenceNumber: '2222333444555', proofKey, amountPaid: 66000 });
    expect(payment.receiptNumber).toBeUndefined();
    expect(await stageOf(stageId)).toMatchObject({ status: PaymentStageStatus.PROOF_SUBMITTED, amountPaid: 0, creditApplied: 0, remainingBalance: 66000 });
    // The customer's Payment Details gets the receipt it uploaded with that payment.
    const history = await getMyPaymentHistory(customerB);
    expect(history.find((row) => row._id === String(payment._id))).toMatchObject({ method: 'gcash', referenceNumber: '2222333444555', proofKey });
    expect(history.filter((row) => row.proofKey).every((row) => row.proofKey!.startsWith(`payment-proofs/${customerB}/`))).toBe(true);
  });
});
