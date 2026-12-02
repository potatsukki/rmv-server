import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  projectFind: vi.fn(),
  planFind: vi.fn(),
  paymentFind: vi.fn(),
  paid: vi.fn(),
  paidReservations: vi.fn(),
  reconcile: vi.fn(),
  announce: vi.fn(),
  workload: vi.fn(),
  assignLead: vi.fn(),
}));
const lean = (rows: unknown) => ({ select: () => ({ lean: async () => rows }) });

vi.mock('../../models/index.js', () => ({
  Project: { find: (filter: unknown) => lean(mocks.projectFind(filter)) },
  PaymentPlan: { find: (filter: unknown) => lean(mocks.planFind(filter)) },
  Payment: { find: (filter: unknown) => lean(mocks.paymentFind(filter)) },
  User: {},
}));
vi.mock('./fabrication-start.js', () => ({
  hasRequiredInitialFabricationPayment: mocks.paid,
  paidReservations: mocks.paidReservations,
  reconcileFabricationStart: mocks.reconcile,
  announceReservedProjectStart: mocks.announce,
}));
vi.mock('./projects.service.js', () => ({
  listFabricationStaffWorkload: mocks.workload,
  autoAssignFabricationLead: mocks.assignLead,
}));
vi.mock('../../utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import {
  autoAssignWaitingFabricationProjects, listProjectsWaitingForFabricator, pickAutoAssignLead, startReadyReservations,
} from './fabrication-auto-assign.js';
import { FabricationStatus, PaymentStageStatus, ProjectStatus } from '../../utils/constants.js';

type Member = Parameters<typeof pickAutoAssignLead>[0][number];

function member(overrides: Partial<Member>): Member {
  return {
    _id: 'staff', firstName: 'Ana', lastName: 'Reyes', availabilityNote: undefined,
    workloadStatus: 'available', activeProjectCount: 0, activeProjects: [], deliveryDates: [],
    freeAt: null, lowestProgressPercent: 100, hasTeamProject: false, teamStatus: 'free',
    reservedProjects: [], hasPaidReservation: false,
    ...overrides,
  } as Member;
}

const qcProject = {
  _id: 'p-qc', projectNumber: 'PRJ-2026-00051', title: 'Gate', status: ProjectStatus.FABRICATION,
  roles: ['lead' as const], currentStage: FabricationStatus.QUALITY_CHECK, stageIndex: 6, stageCount: 8, progressPercent: 75,
  nearCompletion: true, estimatedCompletionDate: null,
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.projectFind.mockReturnValue([]);
  mocks.planFind.mockReturnValue([]);
  mocks.paymentFind.mockReturnValue([]);
  mocks.paid.mockResolvedValue(true);
  mocks.paidReservations.mockResolvedValue([]);
  mocks.reconcile.mockResolvedValue({ project: null, paymentReady: true, activated: false });
  mocks.announce.mockResolvedValue(undefined);
  mocks.workload.mockResolvedValue([]);
  mocks.assignLead.mockResolvedValue({ _id: 'assigned' });
});

describe('pickAutoAssignLead', () => {
  it('names the eligible project with the earliest deadline, regardless of stage or progress', () => {
    const early = { ...qcProject, _id: 'early', currentStage: FabricationStatus.FABRICATION, progressPercent: 10, estimatedCompletionDate: new Date('2026-11-21') };
    const later = { ...qcProject, _id: 'later', progressPercent: 95, estimatedCompletionDate: new Date('2026-12-01') };
    const finishing = member({ teamStatus: 'finishing', activeProjects: [later, qcProject, early] });
    expect(pickAutoAssignLead([finishing])?.reason).toMatchObject({ kind: 'nearest_completion', fromProject: { _id: 'early', estimatedCompletionDate: early.estimatedCompletionDate } });
  });

  it('takes the first free fabricator from the sorted workload list', () => {
    const free = member({ _id: 'free' });
    const finishing = member({ _id: 'finishing', workloadStatus: 'busy', teamStatus: 'finishing', activeProjects: [qcProject] });
    expect(pickAutoAssignLead([free, finishing])).toEqual({ member: free, reason: { kind: 'free' } });
  });

  it('otherwise takes the one nearest completion, naming the project that reached Quality Check', () => {
    const away = member({ _id: 'away', workloadStatus: 'on_leave' });
    const finishing = member({ _id: 'finishing', workloadStatus: 'busy', teamStatus: 'finishing', activeProjects: [qcProject] });
    expect(pickAutoAssignLead([away, finishing])).toEqual({
      member: finishing,
      reason: { kind: 'nearest_completion', fromProject: { _id: 'p-qc', projectNumber: 'PRJ-2026-00051', title: 'Gate', stage: 'quality_check', estimatedCompletionDate: null } },
    });
  });

  it('never picks someone still in the workshop, on leave or unavailable', () => {
    expect(pickAutoAssignLead([
      member({ _id: 'busy', workloadStatus: 'busy', teamStatus: 'busy' }),
      member({ _id: 'leave', workloadStatus: 'on_leave' }),
      member({ _id: 'off', workloadStatus: 'unavailable', teamStatus: 'finishing' }),
    ])).toBeNull();
  });

  it('skips someone whose paid reservation waits for them (it is their next project), but not an unpaid one', () => {
    const spokenFor = member({ _id: 'andrew', hasPaidReservation: true, reservedProjects: [{ _id: 'r', projectNumber: 'PRJ-9', title: 'Gate', role: 'lead', paid: true }] });
    const onHold = member({ _id: 'cy', reservedProjects: [{ _id: 'h', projectNumber: 'PRJ-8', title: 'Rail', role: 'lead', paid: false }] });
    expect(pickAutoAssignLead([spokenFor, onHold])).toEqual({ member: onHold, reason: { kind: 'free' } });
    expect(pickAutoAssignLead([spokenFor])).toBeNull();
  });
});

describe('startReadyReservations', () => {
  it("starts each lead's earliest paid reservation first, and keeps a busy lead's later ones waiting", async () => {
    mocks.paidReservations.mockResolvedValue([
      { _id: 'andrew-late', projectNumber: 'PRJ-3', fabricationLeadId: 'andrew', createdAt: new Date('2026-11-01') },
      { _id: 'andrew-early', projectNumber: 'PRJ-1', fabricationLeadId: 'andrew', createdAt: new Date('2026-11-01') },
      { _id: 'ben-only', projectNumber: 'PRJ-2', fabricationLeadId: 'ben', createdAt: new Date('2026-11-01') },
    ]);
    mocks.planFind.mockReturnValue([
      { projectId: 'andrew-late', stages: [{ stageId: 'a-late' }] },
      { projectId: 'andrew-early', stages: [{ stageId: 'a-early' }] },
      { projectId: 'ben-only', stages: [{ stageId: 'b' }] },
    ]);
    mocks.paymentFind.mockReturnValue([
      { stageId: 'a-late', verifiedAt: new Date('2026-11-27T09:00:00Z') },
      { stageId: 'a-early', verifiedAt: new Date('2026-11-25T09:00:00Z') },
      { stageId: 'b', verifiedAt: new Date('2026-11-26T09:00:00Z') },
    ]);
    const started = { _id: 'andrew-early', title: 'Gate' };
    mocks.reconcile.mockImplementation(async (id: string) => (id === 'andrew-early'
      ? { project: started, paymentReady: true, activated: true }
      : { project: { _id: id }, paymentReady: true, activated: false, waitingFor: { staffId: 'ben', projectNumber: 'PRJ-7' } }));

    await expect(startReadyReservations('fabrication_update')).resolves.toBe(1);
    // Andrew's later reservation is not even tried: his earliest one just started.
    expect(mocks.reconcile.mock.calls.map(([id]) => id)).toEqual(['andrew-early', 'ben-only']);
    expect(mocks.announce).toHaveBeenCalledTimes(1);
    expect(mocks.announce).toHaveBeenCalledWith(started);
  });

  it('runs before the general line in every auto-assign, and a failed start never throws', async () => {
    mocks.paidReservations.mockResolvedValue([{ _id: 'r-1', fabricationLeadId: 'andrew' }]);
    mocks.reconcile.mockRejectedValue(new Error('database hiccup'));
    mocks.projectFind.mockReturnValue([{ _id: 'p-1' }]);
    mocks.workload.mockResolvedValue([member({ _id: 'free' })]);

    await expect(autoAssignWaitingFabricationProjects('sweep')).resolves.toBe(1);
    expect(mocks.reconcile.mock.invocationCallOrder[0]).toBeLessThan(mocks.assignLead.mock.invocationCallOrder[0]!);
  });
});

describe('listProjectsWaitingForFabricator', () => {
  it('lists only paid projects without a lead, the earliest verified downpayment first', async () => {
    mocks.projectFind.mockReturnValue([
      { _id: 'late', projectNumber: 'PRJ-3', createdAt: new Date('2026-11-01') },
      { _id: 'unpaid', projectNumber: 'PRJ-2', createdAt: new Date('2026-10-01') },
      { _id: 'early', projectNumber: 'PRJ-1', createdAt: new Date('2026-11-20') },
    ]);
    mocks.paid.mockImplementation(async (id: string) => id !== 'unpaid');
    mocks.planFind.mockReturnValue([
      { projectId: 'late', stages: [{ stageId: 'late-1' }, { stageId: 'late-2' }], createdAt: new Date('2026-11-02') },
      { projectId: 'early', stages: [{ stageId: 'early-1' }], createdAt: new Date('2026-11-21') },
    ]);
    mocks.paymentFind.mockReturnValue([
      { stageId: 'late-1', verifiedAt: new Date('2026-11-26T09:00:00Z') },
      { stageId: 'early-1', verifiedAt: new Date('2026-11-25T09:00:00Z') },
    ]);

    const waiting = await listProjectsWaitingForFabricator();

    expect(waiting.map((project) => project._id)).toEqual(['early', 'late']);
    expect(mocks.projectFind.mock.calls[0]![0]).toEqual({ status: ProjectStatus.PAYMENT_PENDING, fabricationLeadId: null });
    // Only the first stage of each plan (the downpayment / full payment) counts.
    expect(mocks.paymentFind.mock.calls[0]![0]).toEqual({ stageId: { $in: ['late-1', 'early-1'] }, status: PaymentStageStatus.VERIFIED });
  });
});

describe('autoAssignWaitingFabricationProjects', () => {
  it('gives each waiting project the next lead, refreshing the workload after every pick', async () => {
    mocks.projectFind.mockReturnValue([{ _id: 'p-1', projectNumber: 'PRJ-1' }]);
    const finishing = member({ _id: 'lance', workloadStatus: 'busy', teamStatus: 'finishing', activeProjects: [qcProject] });
    mocks.workload.mockResolvedValue([member({ _id: 'busy', workloadStatus: 'busy', teamStatus: 'busy' }), finishing]);

    await expect(autoAssignWaitingFabricationProjects('fabrication_update')).resolves.toBe(1);
    expect(mocks.assignLead).toHaveBeenCalledWith('p-1', 'lance', expect.objectContaining({ kind: 'nearest_completion' }));
  });

  it('stops when nobody is free or finishing, so the rest keep waiting', async () => {
    mocks.projectFind.mockReturnValue([{ _id: 'p-1' }, { _id: 'p-2' }]);
    mocks.planFind.mockReturnValue([]);
    mocks.workload
      .mockResolvedValueOnce([member({ _id: 'free' })])
      .mockResolvedValueOnce([member({ _id: 'free', workloadStatus: 'busy', teamStatus: 'busy' })]);

    await expect(autoAssignWaitingFabricationProjects('payment_verified')).resolves.toBe(1);
    expect(mocks.assignLead).toHaveBeenCalledTimes(1);
    expect(mocks.assignLead).toHaveBeenCalledWith('p-1', 'free', { kind: 'free' });
  });

  it('skips a project whose assignment fails or was taken meanwhile, and never throws', async () => {
    mocks.projectFind.mockReturnValue([{ _id: 'p-1' }, { _id: 'p-2' }, { _id: 'p-3' }]);
    mocks.workload.mockResolvedValue([member({ _id: 'free' })]);
    mocks.assignLead
      .mockRejectedValueOnce(new Error('Another team assignment for this fabricator is being saved right now.'))
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ _id: 'p-3' });

    await expect(autoAssignWaitingFabricationProjects('sweep')).resolves.toBe(1);
    expect(mocks.assignLead.mock.calls.map(([projectId]) => projectId)).toEqual(['p-1', 'p-2', 'p-3']);

    mocks.projectFind.mockImplementation(() => { throw new Error('database down'); });
    await expect(autoAssignWaitingFabricationProjects('sweep')).resolves.toBe(0);
  });

  it('does nothing when no paid project is waiting', async () => {
    mocks.projectFind.mockReturnValue([{ _id: 'unpaid' }]);
    mocks.paid.mockResolvedValue(false);
    await expect(autoAssignWaitingFabricationProjects('sweep')).resolves.toBe(0);
    expect(mocks.workload).not.toHaveBeenCalled();
  });
});
