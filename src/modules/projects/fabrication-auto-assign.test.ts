import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  projectFind: vi.fn(),
  planFind: vi.fn(),
  paymentFind: vi.fn(),
  paid: vi.fn(),
  paidReservations: vi.fn(),
  paidAutoReservations: vi.fn(),
  moveReservation: vi.fn(),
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
  paidAutoReservations: mocks.paidAutoReservations,
  reconcileFabricationStart: mocks.reconcile,
  announceReservedProjectStart: mocks.announce,
}));
vi.mock('./projects.service.js', () => ({
  listFabricationStaffWorkload: mocks.workload,
  autoAssignFabricationLead: mocks.assignLead,
  moveAutoReservation: mocks.moveReservation,
}));
vi.mock('../../utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import {
  autoAssignWaitingFabricationProjects, listProjectsWaitingForFabricator, moveAutoReservationsToFreeLeads, pickAutoAssignLead,
  startReadyReservations,
} from './fabrication-auto-assign.js';
import { FabricationStatus, PaymentStageStatus, ProjectStatus } from '../../utils/constants.js';

type Member = Parameters<typeof pickAutoAssignLead>[0][number];

function member(overrides: Partial<Member>): Member {
  return {
    _id: 'staff', firstName: 'Ana', lastName: 'Reyes', availabilityNote: undefined,
    workloadStatus: 'available', activeProjectCount: 0, activeProjects: [], deliveryDates: [],
    freeAt: null, lowestProgressPercent: 100, hasTeamProject: false, teamStatus: 'free',
    reservedProjects: [], hasPaidReservation: false, currentProjectId: null, progressPercent: null,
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
  mocks.paidAutoReservations.mockResolvedValue([]);
  mocks.moveReservation.mockResolvedValue({ _id: 'moved' });
  mocks.reconcile.mockResolvedValue({ project: null, paymentReady: true, activated: false });
  mocks.announce.mockResolvedValue(undefined);
  mocks.workload.mockResolvedValue([]);
  mocks.assignLead.mockResolvedValue({ _id: 'assigned' });
});

describe('pickAutoAssignLead', () => {
  it('names their current project and its % (all items), not a target date (lifecycle only, 2026-12-04)', () => {
    const older = { ...qcProject, _id: 'older', estimatedCompletionDate: new Date('2026-11-21') };
    const finishing = member({ teamStatus: 'finishing', activeProjects: [older, qcProject], currentProjectId: 'p-qc', progressPercent: 75 });
    expect(pickAutoAssignLead([finishing])?.reason).toEqual({
      kind: 'nearest_completion',
      fromProject: { _id: 'p-qc', projectNumber: 'PRJ-2026-00051', title: 'Gate', stage: FabricationStatus.QUALITY_CHECK, progressPercent: 75 },
    });
  });

  it('takes the first free fabricator from the sorted workload list', () => {
    const free = member({ _id: 'free' });
    const finishing = member({ _id: 'finishing', workloadStatus: 'busy', teamStatus: 'finishing', activeProjects: [qcProject] });
    expect(pickAutoAssignLead([free, finishing])).toEqual({ member: free, reason: { kind: 'free' } });
  });

  it('otherwise takes the one nearest completion, naming the project that reached Quality Check', () => {
    const away = member({ _id: 'away', workloadStatus: 'on_leave' });
    const finishing = member({ _id: 'finishing', workloadStatus: 'busy', teamStatus: 'finishing', activeProjects: [qcProject], currentProjectId: 'p-qc', progressPercent: 75 });
    expect(pickAutoAssignLead([away, finishing])).toEqual({
      member: finishing,
      reason: { kind: 'nearest_completion', fromProject: { _id: 'p-qc', projectNumber: 'PRJ-2026-00051', title: 'Gate', stage: 'quality_check', progressPercent: 75 } },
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

describe('pickAutoAssignLead with allowBusy (furthest along, lifecycle only 2026-12-04)', () => {
  const workshop = (id: string, date: string | null) => ({
    ...qcProject, _id: id, projectNumber: id, currentStage: FabricationStatus.WELDING, nearCompletion: false,
    estimatedCompletionDate: date ? new Date(date) : null,
  });

  it('reserves for the first busy one (server order = furthest along), naming their current project and %', () => {
    const juan = member({ _id: 'juan', workloadStatus: 'busy', teamStatus: 'busy', activeProjects: [workshop('PRJ-J', '2026-12-30')], currentProjectId: 'PRJ-J', progressPercent: 38 });
    const pedro = member({ _id: 'pedro', workloadStatus: 'busy', teamStatus: 'busy', activeProjects: [workshop('PRJ-P', '2026-12-01')], currentProjectId: 'PRJ-P', progressPercent: 13 });
    expect(pickAutoAssignLead([juan, pedro])).toBeNull();
    expect(pickAutoAssignLead([juan, pedro], { allowBusy: true })).toEqual({
      member: juan,
      reason: {
        kind: 'furthest_along',
        fromProject: { _id: 'PRJ-J', projectNumber: 'PRJ-J', title: 'Gate', stage: FabricationStatus.WELDING, progressPercent: 38 },
      },
    });
  });

  it('still prefers someone free or finishing, and skips away people and anyone with a paid next project', () => {
    const juan = member({ _id: 'juan', workloadStatus: 'busy', teamStatus: 'busy', hasPaidReservation: true, activeProjects: [workshop('PRJ-J', '2026-12-10')] });
    const away = member({ _id: 'away', workloadStatus: 'on_leave' });
    const pedro = member({ _id: 'pedro', workloadStatus: 'busy', teamStatus: 'busy', activeProjects: [workshop('PRJ-P', '2026-12-18')] });
    const finishing = member({ _id: 'fin', workloadStatus: 'busy', teamStatus: 'finishing', activeProjects: [qcProject] });
    expect(pickAutoAssignLead([juan, away, pedro], { allowBusy: true })?.member._id).toBe('pedro');
    expect(pickAutoAssignLead([juan, away, pedro, finishing], { allowBusy: true })?.reason.kind).toBe('nearest_completion');
    expect(pickAutoAssignLead([juan, away], { allowBusy: true })).toBeNull();
  });

  it('names the project still in the workshop (the current one), not an older one already at Quality Check', () => {
    const atQc = { ...qcProject, _id: 'qc', estimatedCompletionDate: new Date('2026-12-03') };
    const juan = member({ _id: 'juan', workloadStatus: 'busy', teamStatus: 'busy', activeProjects: [atQc, workshop('PRJ-J', '2026-12-10')], currentProjectId: 'PRJ-J', progressPercent: 38 });
    expect(pickAutoAssignLead([juan], { allowBusy: true })?.reason).toMatchObject({ kind: 'furthest_along', fromProject: { _id: 'PRJ-J' } });
  });
});

describe('moveAutoReservationsToFreeLeads', () => {
  const reservation = { _id: 'p-1', projectNumber: 'PRJ-1', fabricationLeadId: 'juan', createdAt: new Date('2026-12-01') };

  it('moves a system reservation to someone who became free first', async () => {
    mocks.paidAutoReservations.mockResolvedValue([reservation]);
    mocks.workload.mockResolvedValue([
      member({ _id: 'pedro', workloadStatus: 'busy', teamStatus: 'finishing', activeProjects: [qcProject] }),
      member({ _id: 'juan', workloadStatus: 'busy', teamStatus: 'busy' }),
    ]);
    await expect(moveAutoReservationsToFreeLeads('sweep')).resolves.toBe(1);
    expect(mocks.moveReservation).toHaveBeenCalledWith('p-1', 'juan', 'pedro', expect.objectContaining({ kind: 'nearest_completion' }));
  });

  it('keeps its lead when nobody is free, or when the lead is no longer busy (it starts for them)', async () => {
    mocks.paidAutoReservations.mockResolvedValue([reservation]);
    mocks.workload.mockResolvedValue([
      member({ _id: 'juan', workloadStatus: 'busy', teamStatus: 'busy' }),
      member({ _id: 'pedro', workloadStatus: 'busy', teamStatus: 'busy' }),
    ]);
    await expect(moveAutoReservationsToFreeLeads('sweep')).resolves.toBe(0);
    mocks.workload.mockResolvedValue([member({ _id: 'juan', workloadStatus: 'busy', teamStatus: 'finishing' }), member({ _id: 'free' })]);
    await expect(moveAutoReservationsToFreeLeads('sweep')).resolves.toBe(0);
    expect(mocks.moveReservation).not.toHaveBeenCalled();
  });

  it('never throws when a move fails', async () => {
    mocks.paidAutoReservations.mockResolvedValue([reservation]);
    mocks.workload.mockResolvedValue([member({ _id: 'free' }), member({ _id: 'juan', workloadStatus: 'busy', teamStatus: 'busy' })]);
    mocks.moveReservation.mockRejectedValue(new Error('lock held'));
    await expect(moveAutoReservationsToFreeLeads('sweep')).resolves.toBe(0);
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

  it('reserves for the busy one furthest along when nobody is free, and stops once each has a paid next project', async () => {
    mocks.projectFind.mockReturnValue([{ _id: 'p-1' }, { _id: 'p-2' }, { _id: 'p-3' }]);
    mocks.planFind.mockReturnValue([]);
    mocks.workload
      .mockResolvedValueOnce([member({ _id: 'free' })])
      .mockResolvedValueOnce([member({ _id: 'free', workloadStatus: 'busy', teamStatus: 'busy' })])
      .mockResolvedValueOnce([member({ _id: 'free', workloadStatus: 'busy', teamStatus: 'busy', hasPaidReservation: true })]);

    await expect(autoAssignWaitingFabricationProjects('payment_verified')).resolves.toBe(2);
    expect(mocks.assignLead).toHaveBeenCalledTimes(2);
    expect(mocks.assignLead).toHaveBeenNthCalledWith(1, 'p-1', 'free', { kind: 'free' });
    expect(mocks.assignLead).toHaveBeenNthCalledWith(2, 'p-2', 'free', expect.objectContaining({ kind: 'furthest_along' }));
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
