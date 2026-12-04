import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../services/receipt-costing.js', () => ({ getReceiptCosting: vi.fn() }));

const {
  mockPaymentFindById,
  mockPaymentFind,
  mockProjectFindById,
  mockProjectFindOneAndUpdate,
  mockProjectItemUpdateMany,
  mockProjectItemFind,
  mockPaymentPlanFindOne,
  mockPaymentPlanFindById,
  mockPaymentCreate,
  mockUserFindById,
  mockAppointmentFindById,
  mockReceiptCounterUpdate,
  mockAuditCreate,
} = vi.hoisted(() => ({
  mockPaymentFindById: vi.fn(),
  mockPaymentFind: vi.fn(),
  mockProjectFindById: vi.fn(),
  mockProjectFindOneAndUpdate: vi.fn(),
  mockProjectItemUpdateMany: vi.fn(),
  mockProjectItemFind: vi.fn(),
  mockPaymentPlanFindOne: vi.fn(),
  mockPaymentPlanFindById: vi.fn(),
  mockPaymentCreate: vi.fn(),
  mockUserFindById: vi.fn(),
  mockAppointmentFindById: vi.fn(),
  mockReceiptCounterUpdate: vi.fn(),
  mockAuditCreate: vi.fn(),
}));

vi.mock('../../models/index.js', () => ({
  PaymentPlan: { findOne: mockPaymentPlanFindOne, findById: mockPaymentPlanFindById },
  Payment: {
    findById: mockPaymentFindById,
    find: mockPaymentFind,
    create: mockPaymentCreate,
  },
  Project: {
    findById: mockProjectFindById,
    findOneAndUpdate: mockProjectFindOneAndUpdate,
  },
  ProjectItem: {
    find: mockProjectItemFind,
    updateMany: mockProjectItemUpdateMany,
  },
  User: { findById: mockUserFindById },
  AuditLog: { create: mockAuditCreate },
  ReceiptCounter: { findOneAndUpdate: mockReceiptCounterUpdate },
  Appointment: { findById: mockAppointmentFindById },
}));
vi.mock('../../models/Payment.js', () => ({ PaymentPlan: { findOne: mockPaymentPlanFindOne, findById: mockPaymentPlanFindById } }));

vi.mock('../notifications/socket.service.js', () => ({
  createAndSendNotification: vi.fn(),
  notifyRole: vi.fn(),
  notifyUsers: vi.fn(),
  emitUserEvent: vi.fn(),
  emitRoleEvent: vi.fn(),
  emitPaymentsQueueUpdated: vi.fn(),
}));

const realtimeMocks = vi.hoisted(() => ({ emitPaymentStages: vi.fn() }));
vi.mock('../reports/payment-stages-realtime.js', () => ({ emitPaymentStagesUpdated: realtimeMocks.emitPaymentStages }));

vi.mock('../notifications/email.service.js', () => ({
  sendPaymentVerifiedEmail: vi.fn(),
  sendPaymentDeclinedEmail: vi.fn(),
}));

vi.mock('../../services/paymongo.service.js', () => ({
  createStageCheckoutSession: vi.fn(),
}));

vi.mock('../../services/receipt.service.js', () => ({
  generateReceiptPdf: vi.fn(),
}));

vi.mock('../../config/r2.js', () => ({
  r2Client: {
    send: vi.fn(),
  },
}));

vi.mock('../../modules/uploads/upload.service.js', () => ({
  generateDownloadUrl: vi.fn(),
}));

vi.mock('../../config/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    R2_BUCKET_NAME: 'test-bucket',
  },
}));

vi.mock('../../utils/logger.js', () => ({
  logger: {
    info: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('../projects/fabrication-auto-assign.js', () => ({
  autoAssignWaitingFabricationProjects: vi.fn().mockResolvedValue(0),
}));
// The start of a reserved project checks its lead under fabricator locks (real-DB tests cover them).
vi.mock('../projects/fabrication-scheduling.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../projects/fabrication-scheduling.js')>()),
  findWorkshopConflicts: vi.fn().mockResolvedValue([]),
  lockFabricators: vi.fn(),
}));
vi.mock('../appointments/sales-day-lock.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../appointments/sales-day-lock.js')>()),
  withSalesDayLocks: (fn: (locks: unknown) => unknown) => fn({ held: [] }),
}));

import { reconcileFabricationStart } from '../projects/fabrication-start.js';
import {
  getPaymentEvidenceTrail,
  recordCashPayment,
  listPendingPayments,
  listGcashPayments,
  getReceiptDownloadUrl,
  issueGcashReceipt,
  updatePaymentPlan,
} from './payments.service.js';
import { sendPaymentVerifiedEmail } from '../notifications/email.service.js';
import { generateReceiptPdf } from '../../services/receipt.service.js';
import { r2Client } from '../../config/r2.js';
import { getReceiptCosting } from '../../services/receipt-costing.js';
import { PaymentMethod, PaymentStageStatus, ProjectStatus, Role } from '../../utils/constants.js';

describe('flagged GCash history', () => {
  it('returns rejected duplicates separately from the pending queue with cashier audit details', async () => {
    const history = [{ _id: 'attempt-1', method: 'gcash', duplicateReference: true, paymentStatus: 'rejected',
      rejectionReason: 'Duplicate reference number', rejectedAt: new Date(), rejectionSource: 'system',
      bookingId: { appointmentNumber: 'RMV-APPT-101', serviceTypes: ['Kitchen Counter'] },
      customerId: { firstName: 'Test', lastName: 'Customer' } }];
    const cursor = { populate: vi.fn(), sort: vi.fn(), skip: vi.fn(), limit: vi.fn(), lean: vi.fn().mockResolvedValue(history) };
    cursor.populate.mockReturnValue(cursor); cursor.sort.mockReturnValue(cursor); cursor.skip.mockReturnValue(cursor); cursor.limit.mockReturnValue(cursor);
    mockPaymentFind.mockReturnValue(cursor);
    const flagged = await listPendingPayments({ limit: '100' }, true);
    expect(mockPaymentFind).toHaveBeenCalledWith({ method: 'gcash', duplicateReference: true, paymentStatus: 'rejected' });
    expect(flagged[0]).toMatchObject({ customerName: 'Test Customer', bookingReference: 'RMV-APPT-101', duplicateReference: true, rejectionReason: 'Duplicate reference number' });
    expect(cursor.populate).toHaveBeenCalledWith('rejectedBy', 'firstName lastName');
  });
});

describe('GCash verification history filters', () => {
  function cursorWith(rows: unknown[] = []) {
    const cursor = { populate: vi.fn(), sort: vi.fn(), skip: vi.fn(), limit: vi.fn(), lean: vi.fn().mockResolvedValue(rows) };
    cursor.populate.mockReturnValue(cursor); cursor.sort.mockReturnValue(cursor); cursor.skip.mockReturnValue(cursor); cursor.limit.mockReturnValue(cursor);
    mockPaymentFind.mockReturnValue(cursor);
    return cursor;
  }
  it.each([
    ['pending', { method: 'gcash', paymentStatus: 'pending_verification' }, 1],
    ['verified', { method: 'gcash', paymentStatus: 'paid' }, -1],
    ['rejected', { method: 'gcash', paymentStatus: 'rejected', duplicateReference: { $ne: true } }, -1],
    ['flagged', { method: 'gcash', duplicateReference: true }, -1],
  ] as const)('%s filter queries only matching GCash payments', async (filter, expected, direction) => {
    const cursor = cursorWith();
    await listGcashPayments(filter, {});
    expect(mockPaymentFind).toHaveBeenCalledWith(expected);
    expect(cursor.sort).toHaveBeenCalledWith({ createdAt: direction });
    expect(cursor.populate).toHaveBeenCalledWith('verifiedBy', 'firstName lastName');
  });
  it('all filter is the reviewed history: verified and rejected (incl. flagged), never pending', async () => {
    cursorWith();
    await listGcashPayments('all', {});
    expect(mockPaymentFind).toHaveBeenCalledWith({ method: 'gcash', paymentStatus: { $in: ['paid', 'rejected'] } });
  });
});

function mockPopulateValue<T>(value: T) {
  return {
    populate: vi.fn().mockResolvedValue(value),
  };
}

describe('payments.service evidence trail access', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('returns evidence trail for authorized customer', async () => {
    mockPaymentFindById.mockReturnValueOnce(
      mockPopulateValue({
        _id: 'pay-1',
        projectId: 'project-1',
        status: PaymentStageStatus.VERIFIED,
        method: PaymentMethod.QRPH,
        amountPaid: 1234,
        evidenceTrail: [
          {
            version: 1,
            source: 'paymongo_checkout_webhook',
          },
        ],
      }),
    );

    mockProjectFindById.mockReturnValueOnce({
      select: vi.fn().mockResolvedValue({
        customerId: {
          toString: () => 'customer-1',
        },
        salesStaffId: null,
        engineerIds: [],
        fabricationLeadId: null,
        fabricationAssistantIds: [],
        status: 'payment_pending',
      }),
    });

    const result = await getPaymentEvidenceTrail('pay-1', 'customer-1', [Role.CUSTOMER]);

    expect(result).toMatchObject({
      paymentId: 'pay-1',
      status: PaymentStageStatus.VERIFIED,
      method: PaymentMethod.QRPH,
      amountPaid: 1234,
    });
    expect(result.evidenceTrail).toHaveLength(1);
  });
});

describe('fabrication activation after initial payment', () => {
  beforeEach(() => {
    mockPaymentPlanFindOne.mockResolvedValue({ stages: [{ status: PaymentStageStatus.VERIFIED }] });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('unlocks fabrication updates when payment is ready and a team is already assigned', async () => {
    const project = {
      _id: 'project-1',
      status: ProjectStatus.PAYMENT_PENDING,
      fabricationLeadId: 'fabricator-1',
      engineerIds: [],
      fabricationAssistantIds: [],
      estimatedCompletionDate: new Date('2026-12-05T09:00:00Z'),
    };
    mockProjectFindById.mockResolvedValue(project);
    mockProjectFindOneAndUpdate.mockResolvedValue({ ...project, status: ProjectStatus.FABRICATION });
    mockProjectItemUpdateMany.mockResolvedValue({ modifiedCount: 2 });

    const result = await reconcileFabricationStart(project._id);

    expect(result).toMatchObject({ paymentReady: true, activated: true, project: { status: ProjectStatus.FABRICATION } });
    expect(mockProjectFindOneAndUpdate).toHaveBeenCalledWith(
      { _id: project._id, status: ProjectStatus.PAYMENT_PENDING, fabricationLeadId: 'fabricator-1' },
      { $set: { status: ProjectStatus.FABRICATION } },
      { returnDocument: 'after' },
    );
    expect(mockProjectItemUpdateMany).toHaveBeenCalledWith(
      { projectId: 'project-1', status: ProjectStatus.PAYMENT_PENDING },
      { $set: { status: ProjectStatus.FABRICATION } },
    );
  });

  it('keeps updates locked when payment is ready but no team is assigned', async () => {
    const project = {
      _id: 'project-1',
      status: ProjectStatus.PAYMENT_PENDING,
      fabricationLeadId: null,
    };
    mockProjectFindById.mockResolvedValue(project);

    const result = await reconcileFabricationStart(project._id);

    expect(result).toEqual({ project, paymentReady: true, activated: false });
    expect(project.status).toBe(ProjectStatus.PAYMENT_PENDING);
    expect(mockProjectFindOneAndUpdate).not.toHaveBeenCalled();
    expect(mockProjectItemUpdateMany).not.toHaveBeenCalled();
  });
});

describe('recordCashPayment amount limits', () => {
  const stage = {
    stageId: 'stage-1', label: 'Full Payment', amount: 3000,
    amountPaid: 0, remainingBalance: 3000, status: PaymentStageStatus.PENDING,
  };
  const plan = {
    projectId: 'project-1', totalAmount: 3000, stages: [stage], isImmutable: false,
    save: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(stage, { amount: 3000, amountPaid: 0, remainingBalance: 3000, status: PaymentStageStatus.PENDING });
    plan.isImmutable = false;
    mockPaymentPlanFindOne.mockResolvedValue(plan);
    mockProjectFindById.mockResolvedValue({
      _id: 'project-1', title: 'Railings', customerId: 'customer-1', status: ProjectStatus.PAYMENT_PENDING,
    });
    mockReceiptCounterUpdate.mockResolvedValue({ lastSeq: 1 });
    mockPaymentCreate.mockImplementation(async (input) => ({
      ...input, _id: 'payment-1', evidenceTrail: [], save: vi.fn(),
    }));
    mockUserFindById.mockResolvedValue(null);
  });

  it.each([3500, 3000.01, 999_999_999])('rejects an amount of %s above the outstanding balance before writing', async (amount) => {
    await expect(recordCashPayment('stage-1', amount, 'cashier-1')).rejects.toThrow(/cannot exceed.*amount due/i);
    expect(mockPaymentCreate).not.toHaveBeenCalled();
    expect(mockReceiptCounterUpdate).not.toHaveBeenCalled();
    expect(plan.save).not.toHaveBeenCalled();
    expect(mockAuditCreate).not.toHaveBeenCalled();
  });

  it('uses the unpaid balance after a partial payment', async () => {
    stage.amountPaid = 1000;
    stage.remainingBalance = 2000;
    await expect(recordCashPayment('stage-1', 2500, 'cashier-1')).rejects.toThrow(/cannot exceed.*amount due/i);
    expect(mockPaymentCreate).not.toHaveBeenCalled();
  });

  it.each([0, -1, NaN, Infinity, 1e100, 1.005, 0.0000001, 3000.0000001])('rejects invalid or unsupported cash amounts: %s', async (amount) => {
    await expect(recordCashPayment('stage-1', amount, 'cashier-1')).rejects.toThrow(/valid amount|decimal places|too large/i);
    expect(mockPaymentCreate).not.toHaveBeenCalled();
    expect(plan.save).not.toHaveBeenCalled();
  });

  it('accepts the exact amount due and verifies the stage without excess credit', async () => {
    const result = await recordCashPayment('stage-1', 3000, 'cashier-1');
    expect(result.payment).toMatchObject({ amountPaid: 3000, excessCredit: 0 });
    expect(stage).toMatchObject({ status: PaymentStageStatus.VERIFIED, amountPaid: 3000, remainingBalance: 0 });
    expect(plan.save).toHaveBeenCalledOnce();
  });

  it('preserves partial payments without marking the whole stage paid', async () => {
    await recordCashPayment('stage-1', 1000.25, 'cashier-1');
    expect(stage).toMatchObject({ status: PaymentStageStatus.PENDING, amountPaid: 1000.25, remainingBalance: 1999.75 });
    expect(plan.save).toHaveBeenCalledOnce();
  });

  it('settles a fractional balance without leaving a floating-point remainder', async () => {
    stage.amount = 0.3;
    stage.amountPaid = 0.1;
    stage.remainingBalance = 0.2;
    await recordCashPayment('stage-1', 0.2, 'cashier-1');
    expect(stage).toMatchObject({ status: PaymentStageStatus.VERIFIED, amountPaid: 0.3, remainingBalance: 0 });
  });
});

describe('receipt download for an ocular booking payment (no project)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    const { generateDownloadUrl } = await import('../../modules/uploads/upload.service.js');
    vi.mocked(generateDownloadUrl).mockResolvedValue('https://files.test/receipt.pdf');
    mockPaymentFindById.mockResolvedValue({ _id: 'pay-1', bookingId: 'appt-1', customerId: 'customer-1', receiptKey: 'receipts/1.pdf' });
  });

  it.each([[Role.CASHIER], [Role.ADMIN]])('lets a %s open it', async (role) => {
    await expect(getReceiptDownloadUrl('pay-1', 'staff-1', [role])).resolves.toEqual({ url: 'https://files.test/receipt.pdf', key: 'receipts/1.pdf' });
    expect(mockProjectFindById).not.toHaveBeenCalled();
  });

  it('lets the customer who paid open it, and denies another customer', async () => {
    await expect(getReceiptDownloadUrl('pay-1', 'customer-1', [Role.CUSTOMER])).resolves.toMatchObject({ key: 'receipts/1.pdf' });
    await expect(getReceiptDownloadUrl('pay-1', 'customer-2', [Role.CUSTOMER])).rejects.toThrow('Access denied');
  });
});

describe('approved GCash PDF receipt email', () => {
  const pdf = Buffer.from('%PDF-1.7 test receipt');
  let receiptPayment: Parameters<typeof issueGcashReceipt>[0];

  beforeEach(() => {
    vi.resetAllMocks();
    mockUserFindById.mockImplementation(async (id) => id === 'customer-email'
      ? { firstName: 'Test', lastName: 'Customer', email: 'customer@example.test' }
      : { firstName: 'Ada', lastName: 'Admin' });
    mockProjectFindById.mockResolvedValue({ title: 'Test Project' });
    mockAppointmentFindById.mockResolvedValue({ appointmentNumber: 'APT-TEST' });
    mockPaymentPlanFindOne.mockResolvedValue({ totalAmount: 2000, stages: [
      { stageId: 'final-stage', label: 'Final Payment', amountPaid: 1000, creditApplied: 0 },
    ] });
    mockReceiptCounterUpdate.mockResolvedValue({ lastSeq: 77 });
    vi.mocked(generateReceiptPdf).mockResolvedValue(pdf);
    vi.mocked(r2Client.send).mockResolvedValue({} as never);
    receiptPayment = {
      _id: 'payment-email', customerId: 'customer-email', projectId: 'project-email',
      stageId: 'final-stage', method: PaymentMethod.GCASH, amountPaid: 1000,
      amountRequired: 1000, paymentStatus: 'paid', status: PaymentStageStatus.VERIFIED,
      verifiedBy: 'admin-email', verifiedAt: new Date('2026-12-01T10:00:00Z'),
      save: vi.fn().mockResolvedValue(undefined),
    } as unknown as Parameters<typeof issueGcashReceipt>[0];
  });

  it('emails the approved final payment receipt to the customer with the generated PDF', async () => {
    const costing = { version: 1, rows: [{ label: 'Materials', amount: 1500 }, { label: 'Labor', amount: 500 }], subtotal: 2000, discount: 0, quotationTotal: 2000, adjustments: [], planTotal: 2000 };
    vi.mocked(getReceiptCosting).mockResolvedValue(costing);
    await issueGcashReceipt(receiptPayment);
    expect(generateReceiptPdf).toHaveBeenCalledWith(expect.objectContaining({ costing, totalProjectCost: 2000 }));
    expect(sendPaymentVerifiedEmail).toHaveBeenCalledExactlyOnceWith('customer@example.test', {
      amount: expect.stringContaining('1,000.00'), stageLabel: 'Final Payment',
      receiptNumber: receiptPayment.receiptNumber, projectId: 'project-email', paymentStageId: 'final-stage',
    }, pdf);
    expect(receiptPayment.receiptKey).toMatch(/^receipts\//);
    expect(vi.mocked(receiptPayment.save).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(sendPaymentVerifiedEmail).mock.invocationCallOrder[0]!);
  });

  it('also emails a receipt for an approved ocular booking', async () => {
    receiptPayment.projectId = undefined;
    receiptPayment.bookingId = 'booking-email' as never;
    receiptPayment.stageId = 'ocular-booking-email';
    await issueGcashReceipt(receiptPayment);
    expect(sendPaymentVerifiedEmail).toHaveBeenCalledExactlyOnceWith('customer@example.test',
      expect.objectContaining({ stageLabel: 'Ocular Visit Fee', receiptNumber: receiptPayment.receiptNumber }), pdf);
    expect(getReceiptCosting).not.toHaveBeenCalled();
  });

  it.each(['pending_verification', 'rejected'] as const)('does not email an unapproved %s payment', async (status) => {
    receiptPayment.paymentStatus = status;
    await issueGcashReceipt(receiptPayment);
    expect(sendPaymentVerifiedEmail).not.toHaveBeenCalled();
  });

  it('keeps the paid record and downloadable receipt if email delivery throws', async () => {
    vi.mocked(sendPaymentVerifiedEmail).mockRejectedValue(new Error('Email unavailable'));
    await expect(issueGcashReceipt(receiptPayment)).resolves.toBeUndefined();
    expect(sendPaymentVerifiedEmail).toHaveBeenCalledOnce();
    expect(receiptPayment.paymentStatus).toBe('paid');
    expect(receiptPayment.receiptKey).toMatch(/^receipts\//);
  });

  it('does not send a receipt email without a valid PDF attachment', async () => {
    vi.mocked(generateReceiptPdf).mockRejectedValue(new Error('PDF unavailable'));
    await issueGcashReceipt(receiptPayment);
    expect(sendPaymentVerifiedEmail).not.toHaveBeenCalled();
  });

  it('skips email when the customer has no email address', async () => {
    mockUserFindById.mockResolvedValue({ firstName: 'Test', lastName: 'Customer' });
    await issueGcashReceipt(receiptPayment);
    expect(sendPaymentVerifiedEmail).not.toHaveBeenCalled();
    expect(receiptPayment.save).toHaveBeenCalled();
  });
});

describe('updatePaymentPlan (Payment Stages realtime, 2026-12-04)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuditCreate.mockResolvedValue({});
    mockProjectFindById.mockReturnValue({ select: vi.fn().mockResolvedValue(null) });
  });

  it('tells the cashier/admin Payment Stages chart to reload after the new stages are saved', async () => {
    const save = vi.fn();
    const plan = { _id: 'plan-1', projectId: 'project-1', isImmutable: false, totalAmount: 10000, isPayInFull: false, stages: [] as unknown[], save };
    mockPaymentPlanFindById.mockResolvedValue(plan);

    await updatePaymentPlan('plan-1', { stages: [{ percentage: 50 }, { percentage: 50 }] } as any, 'cashier-1');

    expect(save).toHaveBeenCalled();
    expect(plan.stages).toHaveLength(2);
    expect(realtimeMocks.emitPaymentStages).toHaveBeenCalledWith('payment_plan_updated', 'project-1');
    expect(save.mock.invocationCallOrder[0]).toBeLessThan(realtimeMocks.emitPaymentStages.mock.invocationCallOrder[0]!);
  });

  it('does not announce a plan that cannot be changed', async () => {
    mockPaymentPlanFindById.mockResolvedValue({ _id: 'plan-1', projectId: 'project-1', isImmutable: true, save: vi.fn() });

    await expect(updatePaymentPlan('plan-1', { totalAmount: 1 } as any, 'cashier-1')).rejects.toThrow('cannot be modified');
    expect(realtimeMocks.emitPaymentStages).not.toHaveBeenCalled();
  });
});
