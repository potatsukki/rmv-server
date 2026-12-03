import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  projectFindById: vi.fn(),
  projectFindOneAndUpdate: vi.fn(),
  projectUpdateOne: vi.fn(),
  appointmentFindById: vi.fn(),
  userFindById: vi.fn(),
  auditCreate: vi.fn(),
  paymentCreate: vi.fn(),
  paymentExists: vi.fn(),
  planFind: vi.fn(),
  blueprintFindOne: vi.fn(),
  blueprintFindById: vi.fn(),
  blueprintFindOneAndUpdate: vi.fn(),
  blueprintUpdateOne: vi.fn(),
  blueprintFindRevised: vi.fn(),
  feePolicy: vi.fn(),
  receiptNumber: vi.fn(),
  uploadReceipt: vi.fn(),
  notify: vi.fn(),
  notifyRole: vi.fn(),
  sendEmail: vi.fn(),
}));

vi.mock('../../models/index.js', () => ({
  Project: {
    findById: mocks.projectFindById,
    findOneAndUpdate: mocks.projectFindOneAndUpdate,
    updateOne: mocks.projectUpdateOne,
    find: vi.fn(),
  },
  Appointment: { findById: mocks.appointmentFindById },
  User: { findById: mocks.userFindById },
  AuditLog: { create: mocks.auditCreate },
}));
vi.mock('../../models/Payment.js', () => ({
  Payment: { create: mocks.paymentCreate, exists: mocks.paymentExists },
  PaymentPlan: { find: () => ({ lean: mocks.planFind }) },
}));
vi.mock('../../models/Blueprint.js', () => ({
  Blueprint: {
    findOne: () => ({ sort: () => ({ lean: mocks.blueprintFindOne }) }),
    find: () => ({ select: () => ({ lean: mocks.blueprintFindRevised }) }),
    findById: mocks.blueprintFindById,
    findOneAndUpdate: mocks.blueprintFindOneAndUpdate,
    updateOne: mocks.blueprintUpdateOne,
  },
}));
vi.mock('../notifications/socket.service.js', () => ({
  createAndSendNotification: mocks.notify,
  notifyRole: mocks.notifyRole,
  emitRoleEvent: vi.fn(),
  emitPaymentsQueueUpdated: vi.fn(),
}));
vi.mock('../notifications/email.service.js', () => ({ sendPaymentVerifiedEmail: mocks.sendEmail }));
vi.mock('../config/config.service.js', () => ({ getFeePolicyConfig: mocks.feePolicy }));
vi.mock('../payments/payments.service.js', () => ({
  generateAndUploadReceipt: mocks.uploadReceipt,
  generateNextReceiptNumber: mocks.receiptNumber,
}));
vi.mock('../maps/maps.service.js', () => ({ OCULAR_TOLL_NOTE: 'Toll fees are shouldered by RMV.' }));

import {
  acknowledgeDesignFee,
  applyFeeCreditsToNewPlans,
  deductCreditFromPlan,
  deductCreditFromFinalStage,
  getProjectFeeSummary,
  prepareRevisionFee,
  recordDesignFeePayment,
  recordRevisionFeePayment,
} from './design-fee.service.js';
import { PaymentMethod } from '../../utils/constants.js';

const stage = (amount: number) => ({ amount, remainingBalance: amount, status: 'pending', amountPaid: 0 });

function mockReceipt() {
  mocks.receiptNumber.mockResolvedValueOnce('RMV-2026-00001');
  mocks.uploadReceipt.mockResolvedValueOnce({ key: 'receipts/r.pdf', buffer: Buffer.from('pdf') });
  mocks.userFindById.mockResolvedValue({ firstName: 'Ana', lastName: 'Cruz', email: 'ana@example.com' });
  mocks.paymentCreate.mockImplementationOnce(async (doc) => doc);
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.feePolicy.mockResolvedValue({
    designFeeAmount: 1000, ocularFeeOnProceed: 'separate', revisionFeeAmount: 1000, freeRevisionLimit: 3,
  });
  mocks.blueprintFindRevised.mockResolvedValue([]);
  mocks.paymentExists.mockResolvedValue(null);
});

describe('design fee billed in costing', () => {
  it('refuses the retired prepayment acknowledgment without modifying the project', async () => {
    mocks.projectFindById.mockResolvedValueOnce({ customerId: 'customer-1', designFee: { amount: 1000, status: 'pending' } });
    await expect(acknowledgeDesignFee('project-1', 'customer-1')).rejects.toThrow('included in the project costing');
    expect(mocks.projectFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it.each([PaymentMethod.CASH, PaymentMethod.GCASH, PaymentMethod.BANK_TRANSFER] as const)('refuses a separate %s collection even for an old pending fee', async (method) => {
    mocks.projectFindById.mockResolvedValueOnce({ _id: 'project-1', designFee: { amount: 1000, status: 'pending' } });
    await expect(recordDesignFeePayment('project-1', { method, customerAcknowledgedInPerson: true, referenceNumber: '1234567890123' }, 'cashier-1'))
      .rejects.toThrow('included in the project costing');
    expect(mocks.projectFindOneAndUpdate).not.toHaveBeenCalled();
    expect(mocks.paymentCreate).not.toHaveBeenCalled();
  });

  it('preserves the already-paid protection on historical fees', async () => {
    mocks.projectFindById.mockResolvedValueOnce({ _id: 'project-1', designFee: { amount: 1000, status: 'verified' } });
    await expect(recordDesignFeePayment('project-1', { method: PaymentMethod.CASH }, 'cashier-1')).rejects.toThrow('already paid');
  });
});

describe('revision fee', () => {
  it('is free for revisions 1 to 3 and ₱1,000 with acknowledgment after that', async () => {
    await expect(prepareRevisionFee(3, false)).resolves.toBeNull();
    await expect(prepareRevisionFee(4, false)).rejects.toThrow('non-refundable fee');
    await expect(prepareRevisionFee(4, true)).resolves.toMatchObject({ amount: 1000, status: 'pending', revisionNumber: 4 });
  });

  it('records the revision fee once with its own receipt', async () => {
    const pending = { _id: 'bp-4', projectId: 'project-1', revisionFee: { amount: 1000, status: 'pending', revisionNumber: 4 } };
    mocks.blueprintFindById.mockResolvedValueOnce(pending);
    mocks.projectFindById.mockResolvedValueOnce({ _id: 'project-1', customerId: 'customer-1', title: 'Gate' });
    mocks.blueprintFindOneAndUpdate.mockResolvedValueOnce({ ...pending, uploadedBy: 'engineer-1', revisionFee: { ...pending.revisionFee, status: 'verified' } });
    mockReceipt();

    const result = await recordRevisionFeePayment('bp-4', { method: PaymentMethod.CASH }, 'cashier-1');

    expect(result.receiptNumber).toBe('RMV-2026-00001');
    expect(mocks.paymentCreate).toHaveBeenCalledWith(expect.objectContaining({ stageId: 'revision-fee-bp-4', amountPaid: 1000 }));

    mocks.blueprintFindById.mockResolvedValueOnce({ ...pending, revisionFee: { ...pending.revisionFee, status: 'verified' } });
    await expect(recordRevisionFeePayment('bp-4', { method: PaymentMethod.CASH }, 'cashier-1')).rejects.toThrow('already paid');
  });
});

describe('design fee credit', () => {
  it('waits for review of a historical submitted payment before creating a plan, without claiming or losing its credit', async () => {
    mocks.paymentExists.mockResolvedValueOnce({ _id: 'old-proof' });
    const plan = { totalAmount: 21000, stages: [stage(21000)] };
    await expect(applyFeeCreditsToNewPlans('project-1', [plan])).rejects.toThrow('previously submitted shop drawing payment');
    expect(mocks.projectFindOneAndUpdate).not.toHaveBeenCalled();
    expect(plan.totalAmount).toBe(21000);
  });
  it('deducts an amount from the plan total and keeps stage sums equal to the new total', () => {
    const plan = { totalAmount: 55000, stages: [stage(16500), stage(22000), stage(16500)] };

    expect(deductCreditFromPlan(plan, 1000)).toBe(1000);

    expect(plan.totalAmount).toBe(54000);
    expect(plan.stages.reduce((sum, item) => sum + item.amount, 0)).toBe(54000);
  });

  it('deducts the paid design fee from the final 30% only', async () => {
    mocks.projectFindOneAndUpdate.mockResolvedValueOnce({ designFee: { amount: 1000, status: 'verified' } });
    const plan = { totalAmount: 55000, baseAmount: 50000, surchargePercent: 10, stages: [stage(16500), stage(22000), stage(16500)] };

    await applyFeeCreditsToNewPlans('project-1', [plan] as any);

    expect(plan.stages.map((item) => item.amount)).toEqual([16500, 22000, 15500]);
    expect(plan.stages[2]).toMatchObject({ remainingBalance: 15500, designFeeCredit: 1000 });
    expect(plan).toMatchObject({ totalAmount: 54000, designFeeCredit: 1000 });
  });

  it('deducts it from a full payment and only once', async () => {
    mocks.projectFindOneAndUpdate.mockResolvedValueOnce({ designFee: { amount: 1000, status: 'verified' } });
    const full = { totalAmount: 50000, stages: [stage(50000)] };
    await applyFeeCreditsToNewPlans('project-1', [full] as any);
    expect(full).toMatchObject({ totalAmount: 49000, designFeeCredit: 1000 });

    mocks.projectFindOneAndUpdate.mockResolvedValueOnce(null);
    const later = { totalAmount: 20000, stages: [stage(20000)] };
    await applyFeeCreditsToNewPlans('project-1', [later] as any);
    expect(later.totalAmount).toBe(20000);
  });

  it('caps the deduction at the final stage amount', () => {
    const plan = { totalAmount: 1000, stages: [stage(300), stage(400), stage(300)] };
    expect(deductCreditFromFinalStage(plan, 1000)).toBe(300);
    expect(plan.stages.map((item) => item.amount)).toEqual([300, 400, 0]);
    expect(plan.stages[2]!.status).toBe('verified');
    expect(plan.totalAmount).toBe(700);
  });
});

describe('project fee summary', () => {
  it('shows the latest approved costing design fee per item without charging it again', async () => {
    mocks.projectFindById.mockResolvedValueOnce({ _id: 'project-1', totalCost: 7000 });
    mocks.planFind.mockResolvedValueOnce([]);
    mocks.blueprintFindRevised.mockResolvedValueOnce([]).mockResolvedValueOnce([
      { projectItemId: 'i1', version: 1, quotation: { lineItems: [{ label: 'Design Fee (Layout & Blueprint)', amount: 900 }] } },
      { projectItemId: 'i1', version: 2, quotation: { lineItems: [
        { label: 'Design Fee (Layout & Blueprint)', quantity: 1, materials: 1000, amount: 1000 },
        { label: 'Stainless railing', amount: 4000 },
      ] } },
      { projectItemId: 'i2', version: 1, quotation: { lineItems: [{ label: 'Gate', amount: 2000 }, { label: 'Shop Drawing', amount: 500 }] } },
    ]);
    const summary = await getProjectFeeSummary('project-1');
    expect(summary).toMatchObject({
      // The older label and the new "Shop Drawing" row both count (QA #8).
      costingDesignFee: { amount: 1500 }, projectCost: 7000, designFeeCredit: 0,
      designFee: { amount: 0, status: 'not_required' },
      totalAmountDue: 7000, remainingBalance: 7000,
    });
  });

  it('does not replace a historical paid design fee or invent a costing fee for old quotations', async () => {
    mocks.projectFindById.mockResolvedValueOnce({ _id: 'project-1', totalCost: 5000, designFee: { amount: 750, status: 'verified' } });
    mocks.planFind.mockResolvedValueOnce([]);
    mocks.blueprintFindRevised.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    const summary = await getProjectFeeSummary('project-1');
    expect(summary).toMatchObject({ costingDesignFee: null, designFee: { amount: 750 }, designFeeCredit: 750, totalAmountDue: 5000 });
  });

  it('ignores an obsolete pending fee and charges a quotation containing design work only once', async () => {
    mocks.projectFindById.mockResolvedValueOnce({ _id: 'project-1', totalCost: 51000, designFee: { amount: 1000, status: 'pending' } });
    mocks.planFind.mockResolvedValueOnce([]);
    const summary = await getProjectFeeSummary('project-1');
    expect(summary).toMatchObject({ projectCost: 51000, designFee: { amount: 0, status: 'not_required' }, designFeeCredit: 0, totalAmountDue: 51000, remainingBalance: 51000 });
  });

  const project = (designFee: Record<string, unknown>) => ({
    _id: { toString: () => 'project-1' },
    ocularAppointmentId: 'ocular-1',
    designFee,
  });

  it('settles to zero for an installment plan with the design fee credited before the surcharge', async () => {
    mocks.projectFindById.mockResolvedValueOnce(project({ amount: 1000, status: 'verified' }));
    mocks.appointmentFindById.mockResolvedValueOnce({ ocularFee: 590, ocularFeePaid: true });
    mocks.planFind.mockResolvedValueOnce([{
      totalAmount: 53900, baseAmount: 50000, surchargePercent: 10, designFeeCredit: 1000, ocularFeeCredit: 0,
      stages: [{ amountPaid: 16170 }, { amountPaid: 21560 }, { amountPaid: 16170 }],
    }]);

    const summary = await getProjectFeeSummary('project-1');

    expect(summary).toMatchObject({
      projectCost: 50000,
      installmentSurcharge: 4900,
      designFeeCredit: 1000,
      ocularFee: { amount: 590, status: 'verified', treatment: 'separate' },
      totalAmountDue: 55490, // 50,000 + 4,900 surcharge + 1,000 design + 590 ocular − 1,000 credit
      paymentsReceived: 55490,
      remainingBalance: 0,
    });
  });

  it('adds paid and pending revision fees as separate charges', async () => {
    mocks.projectFindById.mockResolvedValueOnce(project({ amount: 1000, status: 'verified' }));
    mocks.appointmentFindById.mockResolvedValueOnce(null);
    mocks.planFind.mockResolvedValueOnce([]);
    mocks.blueprintFindOne.mockResolvedValueOnce({ quotation: { total: 20000 } });
    mocks.blueprintFindRevised.mockResolvedValueOnce([
      { _id: 'bp-4', version: 4, revisionFee: { amount: 1000, status: 'verified', revisionNumber: 4 } },
      { _id: 'bp-5', version: 5, revisionFee: { amount: 1000, status: 'pending', revisionNumber: 5 } },
    ]);

    const summary = await getProjectFeeSummary('project-1');

    expect(summary.revisionFees).toMatchObject({ count: 2, amount: 2000, paid: 1000, pending: 1000 });
    // 20,000 + 1,000 design + 2,000 revisions − 1,000 upcoming credit = 22,000; received 1,000 design + 1,000 revision.
    expect(summary).toMatchObject({ designFeeCredit: 1000, totalAmountDue: 22000, paymentsReceived: 2000, remainingBalance: 20000 });
  });

  it('shows the delivery fee of the latest approved quotation without charging it twice', async () => {
    mocks.projectFindById.mockResolvedValueOnce(project({ amount: 1000, status: 'verified' }));
    mocks.appointmentFindById.mockResolvedValueOnce(null);
    mocks.planFind.mockResolvedValueOnce([]);
    mocks.blueprintFindOne.mockResolvedValueOnce({ quotation: { total: 20000 } });
    mocks.blueprintFindRevised
      .mockResolvedValueOnce([]) // revision fees
      .mockResolvedValueOnce([ // approved quotations
        { projectItemId: 'item-1', version: 1, quotation: { deliveryFee: { amount: 900, distanceKm: 5, haulingTrips: 1, ratesSnapshot: [] } } },
        { projectItemId: 'item-1', version: 2, quotation: { deliveryFee: { amount: 2550, distanceKm: 25, haulingVehicle: 'truck', haulingTrips: 1, crewDays: 0, ratesSnapshot: [{ key: 'truck', label: 'Truck' }] } } },
      ]);

    const summary = await getProjectFeeSummary('project-1');

    expect(summary.deliveryFee).toEqual({ amount: 2550, label: 'Delivery / Mobilization (25 km · Truck ×1 trip)' });
    // 20,000 already includes delivery: + 1,000 design − 1,000 credit.
    expect(summary).toMatchObject({ projectCost: 20000, totalAmountDue: 20000 });
  });

  it('does not charge the design fee when the customer did not proceed', async () => {
    mocks.projectFindById.mockResolvedValueOnce(project({ amount: 1000, status: 'not_charged' }));
    mocks.appointmentFindById.mockResolvedValueOnce({ ocularFee: 350, ocularFeePaid: true });
    mocks.planFind.mockResolvedValueOnce([]);
    mocks.blueprintFindOne.mockResolvedValueOnce(null);

    const summary = await getProjectFeeSummary('project-1');

    expect(summary).toMatchObject({ projectCost: null, totalAmountDue: 350, paymentsReceived: 350, remainingBalance: 0 });
  });
});
