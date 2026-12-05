import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const dashboardMocks = vi.hoisted(() => ({
  projectCount: vi.fn(),
  projectFind: vi.fn(),
  projectDistinct: vi.fn(),
  paymentCount: vi.fn(),
  paymentAggregate: vi.fn(),
  paymentDistinct: vi.fn(),
  planFind: vi.fn(),
  appointmentCount: vi.fn(),
  userCount: vi.fn(),
  blueprintCount: vi.fn(),
  blueprintDistinct: vi.fn(),
  projectItemFind: vi.fn(),
  fabricationCount: vi.fn(),
  fabricationAggregate: vi.fn(),
  cashCount: vi.fn(),
  discrepancyCount: vi.fn(),
}));

const { mockAuditAggregate, mockAuditCountDocuments } = vi.hoisted(() => ({
  mockAuditAggregate: vi.fn(),
  mockAuditCountDocuments: vi.fn(),
}));

const { mockConfigFindOne, mockConfigFindOneAndUpdate, mockAuditCreate } = vi.hoisted(() => ({
  mockConfigFindOne: vi.fn(),
  mockConfigFindOneAndUpdate: vi.fn(),
  mockAuditCreate: vi.fn(),
}));

const { mockCountPendingReportGroupsForSalesStaff } = vi.hoisted(() => ({
  mockCountPendingReportGroupsForSalesStaff: vi.fn(),
}));

vi.mock('../visit-reports/visit-reports.service.js', () => ({
  countPendingReportGroupsForSalesStaff: mockCountPendingReportGroupsForSalesStaff,
}));

const { mockGetPaymentActivationConfig } = vi.hoisted(() => ({
  mockGetPaymentActivationConfig: vi.fn(),
}));

vi.mock('../config/config.service.js', () => ({
  getPaymentActivationConfig: mockGetPaymentActivationConfig,
}));

// Monthly Revenue = the Revenue Report's rows (2026-12-05); covered on a real DB in dashboard-revenue.integration.test.ts.
vi.mock('./revenue-report.service.js', () => ({ loadRevenueRows: vi.fn(async () => []) }));

vi.mock('../../models/index.js', () => ({
  Project: { countDocuments: dashboardMocks.projectCount, find: dashboardMocks.projectFind, distinct: dashboardMocks.projectDistinct },
  Payment: { countDocuments: dashboardMocks.paymentCount, aggregate: dashboardMocks.paymentAggregate, distinct: dashboardMocks.paymentDistinct },
  PaymentPlan: { find: dashboardMocks.planFind },
  Appointment: { countDocuments: dashboardMocks.appointmentCount },
  FabricationUpdate: { countDocuments: dashboardMocks.fabricationCount, aggregate: dashboardMocks.fabricationAggregate },
  User: { countDocuments: dashboardMocks.userCount },
  CashCollection: { countDocuments: dashboardMocks.cashCount },
  CashDiscrepancy: { countDocuments: dashboardMocks.discrepancyCount },
  VisitReport: {},
  Blueprint: { countDocuments: dashboardMocks.blueprintCount, distinct: dashboardMocks.blueprintDistinct },
  ProjectItem: { find: dashboardMocks.projectItemFind },
  AuditLog: {
    aggregate: mockAuditAggregate,
    countDocuments: mockAuditCountDocuments,
    create: mockAuditCreate,
  },
  Config: {
    findOne: mockConfigFindOne,
    findOneAndUpdate: mockConfigFindOneAndUpdate,
  },
}));

import {
  acknowledgeLifecycleMismatchHotspot,
  getLifecycleMismatchHotspots,
  getDashboardSummary,
  getPaymentStageReport,
  classifyPaymentStage,
  PAYMENT_STAGE_GROUPS,
  todayScheduleFilter,
} from './reports.service.js';
import { buildAppointmentStatusGroupFilter } from '../appointments/appointment-status-groups.js';

function mockExecValue<T>(value: T) {
  return { exec: vi.fn().mockResolvedValue(value) };
}

function mockLeanExecValue<T>(value: T) {
  return {
    lean: vi.fn().mockReturnValue({ exec: vi.fn().mockResolvedValue(value) }),
  };
}

describe('dashboard pending payment projects', () => {
  function plan(projectId: string, stages: object[], status = 'payment_pending', deletedAt: Date | null = null) {
    return { projectId: { _id: projectId, status, deletedAt }, stages };
  }

  const pending = { status: 'pending', amount: 3000, amountPaid: 0 };

  function plansQuery(plans: object[]) {
    const query = {
      select: vi.fn().mockReturnThis(),
      populate: vi.fn().mockReturnThis(),
      lean: vi.fn().mockReturnThis(),
      exec: vi.fn().mockResolvedValue(plans),
    };
    dashboardMocks.planFind.mockReturnValue(query);
    return query;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    for (const count of [dashboardMocks.projectCount, dashboardMocks.paymentCount,
      dashboardMocks.appointmentCount, dashboardMocks.userCount, dashboardMocks.blueprintCount,
      dashboardMocks.fabricationCount, dashboardMocks.cashCount, dashboardMocks.discrepancyCount]) {
      count.mockReturnValue(mockExecValue(0));
    }
    dashboardMocks.paymentAggregate.mockReturnValue(mockExecValue([]));
    dashboardMocks.fabricationAggregate.mockReturnValue(mockExecValue([]));
    plansQuery([]);
  });

  it('counts an unpaid project even when no payment has been submitted for verification', async () => {
    plansQuery([plan('railings', [pending])]);
    const summary = await getDashboardSummary('cashier-1', ['cashier']);
    expect(summary).toMatchObject({ unpaidProjects: 1, pendingPayments: 0 });
  });

  it('counts only assigned projects and their updates on the fabricator dashboard', async () => {
    dashboardMocks.projectFind.mockReturnValue({ select: () => mockLeanExecValue([
      { _id: 'queued', status: 'payment_pending' },
      { _id: 'working', status: 'fabrication' },
      { _id: 'done', status: 'completed' },
    ]) });
    dashboardMocks.projectItemFind.mockReturnValue({ select: () => mockLeanExecValue([]) });
    dashboardMocks.fabricationCount.mockReturnValue(mockExecValue(1));

    const summary = await getDashboardSummary('fabricator-1', ['fabrication_staff']);

    expect(summary).toMatchObject({ totalProjects: 3, activeProjects: 2, fabricationInProgress: 1, completedProjects: 1, completedToday: 1 });
    expect(dashboardMocks.projectFind).toHaveBeenCalledExactlyOnceWith({
      deletedAt: null,
      $or: [
        { fabricationLeadId: 'fabricator-1' },
        { fabricationAssistantIds: 'fabricator-1' },
        { deliveryCrewIds: 'fabricator-1' },
      ],
    });
    expect(dashboardMocks.fabricationCount).toHaveBeenCalledWith(expect.objectContaining({
      updatedBy: 'fabricator-1', projectId: { $in: ['queued', 'working', 'done'] },
    }));
    expect(dashboardMocks.projectCount).not.toHaveBeenCalled();
  });

  it('counts each project once across items and stages and keeps the verification queue separate', async () => {
    plansQuery([
      plan('railings', [pending, pending]),
      plan('railings', [pending]),
      plan('canopy', [{ status: 'proof_submitted', amount: 1000, amountPaid: 0 }]),
      plan('grills', [{ status: 'declined', amount: 1000, amountPaid: 250 }]),
    ]);
    dashboardMocks.paymentCount.mockReturnValue(mockExecValue(1));
    expect(await getDashboardSummary('cashier-1', ['cashier']))
      .toMatchObject({ unpaidProjects: 3, pendingPayments: 1 });
  });

  it('excludes settled, empty, cancelled, deleted and orphaned plans', async () => {
    plansQuery([
      plan('verified', [{ status: 'verified', amount: 3000, amountPaid: 3000 }]),
      plan('settled', [{ ...pending, amountPaid: 3000 }]),
      plan('empty', []),
      plan('cancelled', [pending], 'cancelled'),
      plan('deleted', [pending], 'payment_pending', new Date()),
      { projectId: null, stages: [pending] },
      plan('partial', [{ ...pending, amountPaid: 1500 }]),
    ]);
    expect(await getDashboardSummary('cashier-1', ['cashier']))
      .toMatchObject({ unpaidProjects: 1 });
  });

  it('does not count floating point residue as an unpaid cent', async () => {
    plansQuery([
      plan('rounded', [{ ...pending, amount: 0.1 + 0.2, amountPaid: 0.3 }]),
      plan('cent-due', [{ ...pending, amount: 0.3, amountPaid: 0.29 }]),
    ]);
    expect(await getDashboardSummary('cashier-1', ['cashier']))
      .toMatchObject({ unpaidProjects: 1 });
  });

  describe('customer dashboard counts (same rules as the lists the cards open)', () => {
    const activatedAt = new Date('2026-11-01');

    type TestProject = { _id: string; status: string; designFee?: { status: string } };

    function customerProjects(projects: TestProject[], items: Array<{ projectId: string; status: string }> = []) {
      dashboardMocks.projectFind.mockImplementation(() => ({ select: () => mockLeanExecValue(projects) }));
      dashboardMocks.projectItemFind.mockReturnValue({ select: () => mockLeanExecValue(items) });
    }

    // Payment plans as both plan queries read them: populated for the unpaid-balance count,
    // and stringifying to the project id for the payment-due rules.
    function customerPlan(projectId: string, stages: object[], status = 'payment_pending') {
      return { projectId: { _id: projectId, status, deletedAt: null, toString: () => projectId }, stages };
    }

    function appointmentCounts({ unpaidOcularFees = 0, pendingVisits = 0 } = {}) {
      dashboardMocks.appointmentCount.mockImplementation((filter: Record<string, unknown>) => mockExecValue(
        filter.ocularFeeStatus === 'pending' ? unpaidOcularFees : filter.$or ? pendingVisits : 0,
      ));
    }

    beforeEach(() => {
      dashboardMocks.blueprintDistinct.mockReturnValue(mockExecValue([]));
      dashboardMocks.paymentDistinct.mockReturnValue(mockExecValue([]));
      appointmentCounts();
    });

    it('counts every project of the customer (with or without a contract), by the Projects page listing stage', async () => {
      customerProjects(
        [
          { _id: 'p1', status: 'draft' },
          { _id: 'p2', status: 'submitted' },
          { _id: 'p3', status: 'fabrication' },
          { _id: 'p4', status: 'blueprint' },
          { _id: 'p5', status: 'completed' },
          { _id: 'p6', status: 'cancelled' },
          { _id: 'p7', status: 'payment_pending' },
        ],
        [
          { projectId: 'p4', status: 'fabrication' },
          { projectId: 'p4', status: 'blueprint' },
          { projectId: 'p7', status: 'completed' },
        ],
      );

      const summary = await getDashboardSummary('customer-1', ['customer']);

      expect(summary).toMatchObject({
        totalProjects: 7,
        activeProjects: 4,
        fabricationInProgress: 2,
        completedProjects: 2,
      });
      expect(dashboardMocks.projectFind).toHaveBeenCalledWith({ customerId: 'customer-1' });
      expect(dashboardMocks.projectCount).not.toHaveBeenCalled();
    });

    it('counts each project needing payment once, plus unpaid ocular fees', async () => {
      customerProjects([
        { _id: 'p1', status: 'payment_pending' },
        { _id: 'p2', status: 'approved' },
        { _id: 'p3', status: 'approved' },
        { _id: 'p4', status: 'submitted', designFee: { status: 'pending' } },
        { _id: 'p5', status: 'blueprint', designFee: { status: 'pending' } },
        { _id: 'p6', status: 'blueprint' },
        { _id: 'p7', status: 'cancelled' },
        { _id: 'p8', status: 'fabrication' },
      ]);
      plansQuery([
        customerPlan('p1', [
          { status: 'pending', amount: 3000, amountPaid: 0, activatedAt },
          { status: 'declined', amount: 1000, amountPaid: 0, activatedAt },
          { status: 'pending', amount: 4000, amountPaid: 0, activatedAt: null },
        ]),
        customerPlan('p3', [{ status: 'pending', amount: 3000, amountPaid: 0, activatedAt: null }], 'approved'),
        customerPlan('p8', [
          { status: 'proof_submitted', amount: 1000, amountPaid: 0, activatedAt },
          { status: 'pending', amount: 1000, amountPaid: 1000, activatedAt },
          { status: 'pending', amount: 1000, amountPaid: 0, creditApplied: 1000, activatedAt },
        ], 'fabrication'),
      ]);
      dashboardMocks.paymentDistinct.mockReturnValue(mockExecValue(['design-fee-p5']));
      dashboardMocks.blueprintDistinct.mockReturnValue(mockExecValue(['p6']));
      appointmentCounts({ unpaidOcularFees: 2 });

      const summary = await getDashboardSummary('customer-1', ['customer']);

      // p1 (due stages), p2 (needs a payment plan), p6 (revision fee) + 2 ocular fees.
      // Old unpaid design fees are included through costing and no longer add an amount due.
      expect(summary.pendingPayments).toBe(5);
      expect(dashboardMocks.paymentDistinct).not.toHaveBeenCalled();
      expect(dashboardMocks.appointmentCount).toHaveBeenCalledWith(expect.objectContaining({
        customerId: 'customer-1',
        type: 'ocular',
        ocularFeeStatus: 'pending',
        ocularFee: { $gt: 0 },
        status: { $nin: ['cancelled', 'completed', 'no_show'] },
      }));
      expect(dashboardMocks.paymentCount).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'proof_submitted' }));
      expect(dashboardMocks.planFind).toHaveBeenCalledWith(expect.objectContaining({
        projectId: { $in: ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p8'] },
      }));
    });

    it('counts pending visits with the merged Requested appointment group', async () => {
      customerProjects([]);
      appointmentCounts({ pendingVisits: 3 });

      const summary = await getDashboardSummary('customer-1', ['customer']);

      expect(summary.pendingAppointments).toBe(3);
      expect(dashboardMocks.appointmentCount).toHaveBeenCalledWith({
        customerId: 'customer-1',
        ...buildAppointmentStatusGroupFilter('requested'),
      });
    });

    it.each([
      ['cashier', 'cashier-1', ['cashier'], {}],
      ['admin', 'admin-1', ['admin'], {}],
      ['sales staff (own turnovers only)', 'sales-1', ['sales_staff'], { salesStaffId: 'sales-1' }],
    ])('counts collected cash to receive for the %s, not unpaid cash ocular fees', async (_label, userId, roles, scope) => {
      dashboardMocks.cashCount.mockReturnValue(mockExecValue(6));
      const summary = await getDashboardSummary(userId, roles);
      expect(summary.cashToReceive).toBe(6);
      expect(dashboardMocks.cashCount).toHaveBeenCalledWith({ ...scope, status: 'collected' });
      expect(dashboardMocks.appointmentCount).not.toHaveBeenCalledWith(expect.objectContaining({ ocularFeeStatus: 'cash_pending' }));
      expect(summary).not.toHaveProperty('pendingCashPayments');
    });

    it('counts unresolved cash discrepancies for the admin only', async () => {
      dashboardMocks.discrepancyCount.mockReturnValue(mockExecValue(2));
      expect((await getDashboardSummary('admin-1', ['admin'])).discrepanciesToReview).toBe(2);
      expect(dashboardMocks.discrepancyCount).toHaveBeenCalledWith({ resolved: false });
      dashboardMocks.discrepancyCount.mockClear();
      expect((await getDashboardSummary('cashier-1', ['cashier'])).discrepanciesToReview).toBe(0);
      expect((await getDashboardSummary('sales-1', ['sales_staff'])).discrepanciesToReview).toBe(0);
      expect(dashboardMocks.discrepancyCount).not.toHaveBeenCalled();
    });

    it('does not count cash for roles without Cash Flow', async () => {
      dashboardMocks.cashCount.mockReturnValue(mockExecValue(6));
      expect((await getDashboardSummary('agent-1', ['appointment_agent'])).cashToReceive).toBe(0);
      expect(dashboardMocks.cashCount).not.toHaveBeenCalled();
    });

    it('keeps the cashier count as proofs awaiting verification', async () => {
      dashboardMocks.paymentCount.mockReturnValue(mockExecValue(4));
      const summary = await getDashboardSummary('cashier-1', ['cashier']);
      expect(summary.pendingPayments).toBe(4);
      expect(dashboardMocks.paymentCount).toHaveBeenCalledWith({ status: 'proof_submitted' });
    });
  });

  // User decision 2026-11-27: finished appointments (Completed, Customer Declined, No Show,
  // cancelled) are not counted in Today's Schedule; Sales Staff count only their own.
  describe("today's schedule", () => {
    const notFinished = [buildAppointmentStatusGroupFilter('requested'), buildAppointmentStatusGroupFilter('confirmed')];

    it('uses the Manila date and only appointments still to happen or under way', () => {
      expect(todayScheduleFilter('2026-11-27')).toEqual({ date: '2026-11-27', $or: notFinished });
      const statuses = JSON.stringify(notFinished);
      for (const finished of ['completed', 'ready_for_ocular', 'cancelled', 'no_show']) {
        expect(statuses).not.toContain(`"${finished}"`);
      }
      for (const ongoing of ['requested', 'confirmed', 'on_the_way', 'in_progress']) {
        expect(statuses).toContain(`"${ongoing}"`);
      }
    });

    it('counts only the sales staff own appointments, and the whole operation for agent and admin', () => {
      expect(todayScheduleFilter('2026-11-27', 'sales-1', ['sales_staff'])).toMatchObject({ salesStaffId: 'sales-1' });
      expect(todayScheduleFilter('2026-11-27', 'agent-1', ['appointment_agent'])).not.toHaveProperty('salesStaffId');
      expect(todayScheduleFilter('2026-11-27', 'admin-1', ['admin', 'sales_staff'])).not.toHaveProperty('salesStaffId');
    });

    it('asks the database with that filter for the sales staff dashboard', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      // 7:30 AM Manila on Nov 27 is still Nov 26 in UTC.
      vi.setSystemTime(new Date('2026-11-26T23:30:00Z'));
      try {
        await getDashboardSummary('sales-1', ['sales_staff']);
        expect(dashboardMocks.appointmentCount).toHaveBeenCalledWith(todayScheduleFilter('2026-11-27', 'sales-1', ['sales_staff']));
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

describe('getLifecycleMismatchHotspots', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('returns hotspot summary and trend when a date range is provided', async () => {
    mockAuditAggregate
      .mockReturnValueOnce(
        mockExecValue([
          {
            targetType: 'payments',
            currentStatus: 'pending',
            attemptedStatus: 'verified',
            refreshRequired: true,
            count: 9,
            lastSeenAt: new Date('2026-03-16T09:30:00.000Z'),
          },
        ]),
      )
      .mockReturnValueOnce(
        mockExecValue([
          { targetType: 'payments', count: 12 },
          { targetType: 'projects', count: 5 },
        ]),
      );

    mockConfigFindOne.mockReturnValueOnce(
      mockLeanExecValue({
        key: 'lifecycle_hotspot_acknowledgements',
        value: {
          'payments|pending|verified|1': {
            acknowledgedAt: '2026-03-16T12:00:00.000Z',
            acknowledgedBy: 'admin-1',
          },
        },
      }),
    );

    mockAuditCountDocuments
      .mockReturnValueOnce(mockExecValue(17))
      .mockReturnValueOnce(mockExecValue(10))
      .mockReturnValueOnce(mockExecValue(11));

    const result = await getLifecycleMismatchHotspots({
      dateFrom: '2026-03-10',
      dateTo: '2026-03-17',
      limit: 10,
    });

    expect(result.total).toBe(17);
    expect(result.refreshRequiredTotal).toBe(10);
    expect(result.byTargetType).toEqual([
      { targetType: 'payments', count: 12 },
      { targetType: 'projects', count: 5 },
    ]);
    expect(result.escalationSummary).toMatchObject({
      topTargetType: 'payments',
      ownerTeam: 'Cash Operations',
      ownerRole: 'Cashier Supervisor',
      slaHours: 2,
    });
    expect(result.trend.previousWindowTotal).toBe(11);
    expect(result.trend.trendDelta).toBe(6);
    expect(result.trend.trendPercent).toBeCloseTo(54.5, 1);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      targetType: 'payments',
      isAcknowledged: true,
      acknowledgedBy: 'admin-1',
      escalation: {
        ownerTeam: 'Cash Operations',
        ownerRole: 'Cashier Supervisor',
        slaHours: 2,
      },
    });
    expect(result.acknowledgedCount).toBe(1);
    expect(result.unacknowledgedCount).toBe(0);

    expect(mockAuditAggregate).toHaveBeenCalledTimes(2);
    expect(mockAuditCountDocuments).toHaveBeenCalledTimes(3);
  });

  it('returns null trend fields when no date range is provided', async () => {
    mockAuditAggregate
      .mockReturnValueOnce(mockExecValue([]))
      .mockReturnValueOnce(mockExecValue([]));

    mockConfigFindOne.mockReturnValueOnce(mockLeanExecValue(null));

    mockAuditCountDocuments
      .mockReturnValueOnce(mockExecValue(0))
      .mockReturnValueOnce(mockExecValue(0));

    const result = await getLifecycleMismatchHotspots({ limit: 5 });

    expect(result.total).toBe(0);
    expect(result.refreshRequiredTotal).toBe(0);
    expect(result.byTargetType).toEqual([]);
    expect(result.escalationSummary).toMatchObject({
      topTargetType: 'unknown',
      ownerTeam: 'Platform Operations',
      ownerRole: 'Admin',
      slaHours: 8,
    });
    expect(result.trend).toEqual({
      previousWindowTotal: null,
      trendDelta: null,
      trendPercent: null,
    });
    expect(result.acknowledgedCount).toBe(0);
    expect(result.unacknowledgedCount).toBe(0);
    expect(result.items).toEqual([]);

    expect(mockAuditAggregate).toHaveBeenCalledTimes(2);
    expect(mockAuditCountDocuments).toHaveBeenCalledTimes(2);
  });

  it('stores acknowledgement entries and can clear them', async () => {
    mockConfigFindOne.mockReturnValueOnce(mockLeanExecValue(null));
    mockConfigFindOneAndUpdate.mockReturnValueOnce(mockExecValue({}));
    mockAuditCreate.mockResolvedValueOnce({});

    const acknowledged = await acknowledgeLifecycleMismatchHotspot(
      {
        targetType: 'payments',
        currentStatus: 'pending',
        attemptedStatus: 'verified',
        refreshRequired: true,
        acknowledged: true,
        note: 'Investigating with cashier lead',
      },
      'admin-2',
    );

    expect(acknowledged.acknowledged).toBe(true);
    expect(acknowledged.hotspotKey).toBe('payments|pending|verified|1');
    expect(mockConfigFindOneAndUpdate).toHaveBeenCalled();
    expect(mockAuditCreate).toHaveBeenCalled();

    mockConfigFindOne.mockReturnValueOnce(
      mockLeanExecValue({
        value: {
          'payments|pending|verified|1': {
            acknowledgedAt: '2026-03-18T01:00:00.000Z',
            acknowledgedBy: 'admin-2',
          },
        },
      }),
    );
    mockConfigFindOneAndUpdate.mockReturnValueOnce(mockExecValue({}));
    mockAuditCreate.mockResolvedValueOnce({});

    const cleared = await acknowledgeLifecycleMismatchHotspot(
      {
        targetType: 'payments',
        currentStatus: 'pending',
        attemptedStatus: 'verified',
        refreshRequired: true,
        acknowledged: false,
      },
      'admin-2',
    );

    expect(cleared.acknowledged).toBe(false);
    expect(cleared.acknowledgedAt).toBeNull();
  });
});

describe('getPaymentStageReport amounts receivable', () => {
  function stage(amount: number, amountPaid: number, remainingBalance: number, status = 'pending', creditApplied = 0) {
    return { status, amount, amountPaid, remainingBalance, creditApplied };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    dashboardMocks.projectDistinct.mockResolvedValue([]);
    mockGetPaymentActivationConfig.mockResolvedValue({ reminderGraceDays: 3 });
  });

  it('is never negative when an overpayment was carried to the next stage', async () => {
    // Stage 1 of 10,000 paid with 12,000: the stage keeps 12,000 paid and the 2,000 extra is also
    // added to stage 2 as credit. The old "total - paid" counted that 2,000 twice.
    dashboardMocks.planFind.mockResolvedValue([
      { projectId: 'p-overpaid', stages: [
        stage(10000, 12000, 0, 'verified'),
        stage(2000, 2000, 0, 'verified', 2000),
      ] },
      { projectId: 'p-overpaid-2', stages: [
        stage(10000, 15000, 0, 'verified'),
        stage(10000, 5000, 5000, 'pending', 5000),
      ] },
    ]);

    const report = await getPaymentStageReport({});

    expect(report.totalAmount - report.totalPaid).toBeLessThan(0);
    expect(report.amountsReceivable).toBe(5000);
    expect(report).not.toHaveProperty('totalOutstanding');
  });

  it('counts the whole remaining balance, stages still waiting for fabrication included', async () => {
    dashboardMocks.planFind.mockResolvedValue([
      { projectId: 'p-stage-1-paid', stages: [
        stage(30000, 30000, 0, 'verified'),
        stage(40000, 0, 40000),
        stage(30000, 0, 30000),
      ] },
      { projectId: 'p-unpaid', stages: [stage(15000.25, 0, 15000.25)] },
      { projectId: 'p-partly-paid', stages: [stage(20000, 5000.5, 14999.5, 'declined')] },
    ]);

    const report = await getPaymentStageReport({});

    expect(report.amountsReceivable).toBe(99999.75);
  });

  it('is zero for fully paid plans', async () => {
    dashboardMocks.planFind.mockResolvedValue([
      { projectId: 'p-paid', stages: [stage(50000, 50000, 0, 'verified')] },
    ]);

    const report = await getPaymentStageReport({});

    expect(report.amountsReceivable).toBe(0);
    expect(report.totalPlans).toBe(1);
  });

  it('leaves out the plans of cancelled projects but still lists them in the plan count', async () => {
    dashboardMocks.planFind.mockResolvedValue([
      { projectId: 'p-open', stages: [stage(10000, 0, 10000)] },
      { projectId: 'p-cancelled', stages: [stage(80000, 0, 80000)] },
    ]);
    dashboardMocks.projectDistinct.mockResolvedValue(['p-cancelled']);

    const report = await getPaymentStageReport({});

    expect(dashboardMocks.projectDistinct).toHaveBeenCalledWith('_id', {
      _id: { $in: ['p-open', 'p-cancelled'] },
      status: 'cancelled',
    });
    expect(report.amountsReceivable).toBe(10000);
    expect(report.totalPlans).toBe(2);
  });

  it('skips the project lookup when there are no plans', async () => {
    dashboardMocks.planFind.mockResolvedValue([]);

    const report = await getPaymentStageReport({ dateFrom: '2026-12-01', dateTo: '2026-12-31' });

    expect(dashboardMocks.projectDistinct).not.toHaveBeenCalled();
    expect(report.amountsReceivable).toBe(0);
  });
});

describe('Payment Stages chart groups (2026-12-04)', () => {
  const NOW = new Date('2026-12-04T08:00:00.000Z');
  const daysAgo = (days: number) => new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000);
  function stage(status: string, amount: number, extra: Record<string, unknown> = {}) {
    return { status, amount, amountPaid: 0, creditApplied: 0, remainingBalance: amount, activatedAt: null, ...extra };
  }
  const group = (report: Awaited<ReturnType<typeof getPaymentStageReport>>, key: string) =>
    report.stageGroups.find((entry) => entry.key === key)!;

  beforeEach(() => {
    vi.clearAllMocks();
    dashboardMocks.projectDistinct.mockResolvedValue([]);
    mockGetPaymentActivationConfig.mockResolvedValue({ reminderGraceDays: 3 });
  });

  it('puts each stage in one group', () => {
    expect(classifyPaymentStage(stage('verified', 1000), NOW, 3)).toBe('paid');
    expect(classifyPaymentStage(stage('proof_submitted', 1000, { activatedAt: daysAgo(10) }), NOW, 3)).toBe('for_verification');
    expect(classifyPaymentStage(stage('pending', 1000), NOW, 3)).toBe('not_yet_due');
    expect(classifyPaymentStage(stage('declined', 1000), NOW, 3)).toBe('not_yet_due');
    expect(classifyPaymentStage(stage('pending', 1000, { activatedAt: daysAgo(1) }), NOW, 3)).toBe('due_now');
    expect(classifyPaymentStage(stage('declined', 1000, { activatedAt: daysAgo(1) }), NOW, 3)).toBe('declined');
    expect(classifyPaymentStage(stage('pending', 1000, { activatedAt: daysAgo(4) }), NOW, 3)).toBe('overdue');
    expect(classifyPaymentStage(stage('declined', 1000, { activatedAt: daysAgo(4) }), NOW, 3)).toBe('overdue');
  });

  it('turns overdue exactly when the reminder grace days have passed', () => {
    const justBefore = new Date(daysAgo(3).getTime() + 1000);
    expect(classifyPaymentStage(stage('pending', 1000, { activatedAt: justBefore }), NOW, 3)).toBe('due_now');
    expect(classifyPaymentStage(stage('pending', 1000, { activatedAt: daysAgo(3) }), NOW, 3)).toBe('overdue');
    expect(classifyPaymentStage(stage('pending', 1000, { activatedAt: daysAgo(1) }), NOW, 0)).toBe('overdue');
  });

  it('leaves out ₱0 stages, even the ones marked verified', () => {
    expect(classifyPaymentStage(stage('verified', 0, { remainingBalance: 0 }), NOW, 3)).toBeNull();
    expect(classifyPaymentStage(stage('pending', 0, { remainingBalance: 0 }), NOW, 3)).toBeNull();
  });

  it('returns all six groups in chart order with counts and amounts', async () => {
    dashboardMocks.planFind.mockResolvedValue([
      { projectId: 'p-installment', stages: [
        stage('verified', 30000, { amountPaid: 30000, remainingBalance: 0, activatedAt: daysAgo(20) }),
        stage('pending', 40000, { activatedAt: daysAgo(5) }),
        stage('pending', 30000),
      ] },
      { projectId: 'p-full', stages: [stage('proof_submitted', 15000.5, { activatedAt: daysAgo(1) })] },
      { projectId: 'p-partial', stages: [stage('pending', 20000, { amountPaid: 5000, remainingBalance: 15000, activatedAt: daysAgo(1) })] },
      { projectId: 'p-declined', stages: [stage('declined', 8000, { activatedAt: daysAgo(2) })] },
      { projectId: 'p-credit', stages: [stage('verified', 0, { remainingBalance: 0, activatedAt: daysAgo(1) })] },
    ]);

    const report = await getPaymentStageReport({}, NOW);

    expect(report.stageGroups.map((entry) => entry.key)).toEqual([...PAYMENT_STAGE_GROUPS]);
    expect(report.stageGroups).toEqual([
      { key: 'paid', count: 1, amount: 30000 },
      { key: 'for_verification', count: 1, amount: 15000.5 },
      { key: 'due_now', count: 1, amount: 15000 },
      { key: 'overdue', count: 1, amount: 40000 },
      { key: 'declined', count: 1, amount: 8000 },
      { key: 'not_yet_due', count: 1, amount: 30000 },
    ]);
    expect(report.overdueAfterDays).toBe(3);
  });

  it('leaves out cancelled projects, like Amounts Receivable', async () => {
    dashboardMocks.planFind.mockResolvedValue([
      { projectId: 'p-open', stages: [stage('pending', 10000, { activatedAt: daysAgo(1) })] },
      { projectId: 'p-cancelled', stages: [stage('verified', 50000, { remainingBalance: 0 }), stage('pending', 80000, { activatedAt: daysAgo(9) })] },
    ]);
    dashboardMocks.projectDistinct.mockResolvedValue(['p-cancelled']);

    const report = await getPaymentStageReport({}, NOW);

    expect(group(report, 'due_now')).toEqual({ key: 'due_now', count: 1, amount: 10000 });
    expect(group(report, 'paid').count).toBe(0);
    expect(group(report, 'overdue').count).toBe(0);
  });

  it('adds up to Amounts Receivable for the unpaid groups', async () => {
    dashboardMocks.planFind.mockResolvedValue([
      { projectId: 'p-1', stages: [
        stage('verified', 10000, { amountPaid: 10000, remainingBalance: 0, activatedAt: daysAgo(30) }),
        stage('pending', 12500.25, { activatedAt: daysAgo(8) }),
        stage('pending', 7000),
      ] },
      { projectId: 'p-2', stages: [stage('proof_submitted', 9000, { activatedAt: daysAgo(1) }), stage('declined', 3000.5, { activatedAt: daysAgo(1) })] },
    ]);

    const report = await getPaymentStageReport({}, NOW);
    const unpaid = report.stageGroups.filter((entry) => entry.key !== 'paid').reduce((sum, entry) => sum + entry.amount, 0);

    expect(unpaid).toBeCloseTo(report.amountsReceivable, 2);
    expect(report.amountsReceivable).toBe(31500.75);
  });

  it('counts the whole amount of an unpaid stage saved without a remaining balance', async () => {
    dashboardMocks.planFind.mockResolvedValue([
      { projectId: 'p-legacy', stages: [stage('pending', 6000, { remainingBalance: 0, activatedAt: daysAgo(1) })] },
    ]);

    const report = await getPaymentStageReport({}, NOW);

    expect(group(report, 'due_now')).toEqual({ key: 'due_now', count: 1, amount: 6000 });
  });

  it('uses the payment reminder grace days from Settings', async () => {
    mockGetPaymentActivationConfig.mockResolvedValue({ reminderGraceDays: 7 });
    dashboardMocks.planFind.mockResolvedValue([
      { projectId: 'p-1', stages: [stage('pending', 5000, { activatedAt: daysAgo(5) })] },
    ]);

    const report = await getPaymentStageReport({}, NOW);

    expect(report.overdueAfterDays).toBe(7);
    expect(group(report, 'due_now').count).toBe(1);
    expect(group(report, 'overdue').count).toBe(0);
  });
});
