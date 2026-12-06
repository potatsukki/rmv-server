import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  projectFind: vi.fn(), userFind: vi.fn(), holidayFindOne: vi.fn(), updateAggregate: vi.fn(), itemFind: vi.fn(),
}));
const lean = (rows: unknown) => ({ select: () => ({ lean: async () => rows }) });

vi.mock('../../models/index.js', () => ({
  Project: { find: (filter: unknown) => lean(mocks.projectFind(filter)) },
  ProjectItem: { find: (filter: unknown) => lean(mocks.itemFind(filter)) },
  FabricationUpdate: { aggregate: async (pipeline: unknown) => mocks.updateAggregate(pipeline) },
  User: { find: () => lean(mocks.userFind()) },
  Holiday: { findOne: () => lean(mocks.holidayFindOne()) },
}));

import {
  assertDeliveryCrewFree, assertDeliveryDateAllowed, assertFabricatorsFree, fabricationTrackProgress, manilaToday,
  stageIsNearCompletion, isDeliveryDateUnlocked,
} from './fabrication-scheduling.js';
import { ErrorCode } from '../../utils/appError.js';
import { overallFabricationPercent } from '../../utils/fabricationLifecycle.js';
import { DeliveryType, FabricationStatus, ProjectStatus } from '../../utils/constants.js';

const NOW = new Date('2026-11-18T10:00:00+08:00'); // Wednesday
const SHOP = DeliveryType.SHOP_FABRICATED;
const ON_SITE = DeliveryType.ON_SITE_INSTALLATION;
const latest = (projectId: string, status: string, projectItemId: string | null = null) => ({ _id: { projectId, projectItemId }, status });

beforeEach(() => {
  vi.resetAllMocks();
  mocks.projectFind.mockReturnValue([]);
  mocks.userFind.mockReturnValue([{ _id: 'lance', firstName: 'Lance', lastName: 'Zelot' }, { _id: 'mark', firstName: 'Mark', lastName: 'Perkz' }]);
  mocks.holidayFindOne.mockReturnValue(null);
  mocks.updateAggregate.mockReturnValue([]);
  mocks.itemFind.mockReturnValue([]);
});

describe('one project in the workshop per fabricator', () => {
  it('rejects a lead or assistant still on another project before Quality Check, naming the project', async () => {
    mocks.projectFind.mockReturnValue([
      { _id: 'p-51', projectNumber: 'PRJ-2026-00051', status: ProjectStatus.FABRICATION, deliveryType: SHOP, fabricationLeadId: 'lance', fabricationAssistantIds: [] },
      { _id: 'p-73', projectNumber: 'PRJ-2026-00073', status: ProjectStatus.PAYMENT_PENDING, fabricationLeadId: 'other', fabricationAssistantIds: ['mark'] },
    ]);
    mocks.updateAggregate.mockReturnValue([latest('p-51', FabricationStatus.FINISHING)]);
    await expect(assertFabricatorsFree('project-1', ['lance', 'mark'])).rejects.toMatchObject({
      code: ErrorCode.FABRICATOR_ALREADY_ASSIGNED,
      message: expect.stringContaining('A fabricator can take a new project once every item of the current project reaches Quality Check.'),
    });
    // Only other active projects, and only lead / assistant roles.
    const filter = mocks.projectFind.mock.calls[0]![0];
    expect(filter._id).toEqual({ $ne: 'project-1' });
    expect(filter.$or).toEqual([{ fabricationLeadId: { $in: ['lance', 'mark'] } }, { fabricationAssistantIds: { $in: ['lance', 'mark'] } }]);
  });

  it('allows fabricators with no other active project', async () => {
    await expect(assertFabricatorsFree('project-1', ['lance'])).resolves.toBeUndefined();
  });

  it('allows a fabricator whose other project reached Quality Check (panel: nearest completion takes the next project)', async () => {
    mocks.projectFind.mockReturnValue([
      { _id: 'p-51', projectNumber: 'PRJ-2026-00051', status: ProjectStatus.FABRICATION, deliveryType: ON_SITE, fabricationLeadId: 'lance', fabricationAssistantIds: ['mark'] },
    ]);
    mocks.updateAggregate.mockReturnValue([latest('p-51', FabricationStatus.QUALITY_CHECK)]);
    await expect(assertFabricatorsFree('project-1', ['lance', 'mark'])).resolves.toBeUndefined();

    mocks.updateAggregate.mockReturnValue([latest('p-51', FabricationStatus.INSTALLATION)]);
    await expect(assertFabricatorsFree('project-1', ['lance'])).resolves.toBeUndefined();
  });
});

describe('near completion (Quality Check or later)', () => {
  it('follows the lifecycle only: a passed target date frees nobody, Quality Check with a far date does (2026-12-04)', async () => {
    const projects = [
      { _id: 'welding-past-target', estimatedCompletionDate: '2026-03-30T00:00:00Z' },
      { _id: 'no-update-past-target', estimatedCompletionDate: '2020-01-01T00:00:00Z' },
      { _id: 'qc-far-target', estimatedCompletionDate: '2027-01-01T00:00:00Z' },
      { _id: 'qc-no-target' },
    ].map((project) => ({ ...project, status: ProjectStatus.FABRICATION, deliveryType: SHOP }));
    mocks.updateAggregate.mockReturnValue([
      latest('welding-past-target', FabricationStatus.WELDING),
      latest('qc-far-target', FabricationStatus.QUALITY_CHECK),
      latest('qc-no-target', FabricationStatus.READY_FOR_DELIVERY),
    ]);
    const progress = await fabricationTrackProgress(projects);
    expect(projects.map((project) => progress.get(project._id)?.nearCompletion)).toEqual([false, false, true, true]);
    const before = await fabricationTrackProgress([{ _id: 'pending', status: ProjectStatus.PAYMENT_PENDING }]);
    expect(before.get('pending')).toMatchObject({ nearCompletion: false, averagePercent: 0, tracks: [] });
  });

  it('keeps delivery dates locked before Quality Check', async () => {
    const project = { _id: 'p-1', status: ProjectStatus.FABRICATION, deliveryType: SHOP, estimatedCompletionDate: '2026-11-01T00:00:00+08:00' };
    mocks.updateAggregate.mockReturnValue([latest('p-1', FabricationStatus.CUTTING)]);
    expect((await fabricationTrackProgress([project])).get('p-1')?.nearCompletion).toBe(false);
    expect(await isDeliveryDateUnlocked(project)).toBe(false);
  });

  it('counts Quality Check and every later stage for both lifecycles', () => {
    expect([
      FabricationStatus.FABRICATION, FabricationStatus.WELDING_ASSEMBLY, FabricationStatus.FINISHING,
      FabricationStatus.QUALITY_CHECK, FabricationStatus.INSTALLATION, FabricationStatus.DONE,
    ].map((status) => stageIsNearCompletion(status, ON_SITE))).toEqual([false, false, false, true, true, true]);
    expect([
      FabricationStatus.ASSEMBLY, FabricationStatus.FINISHING, FabricationStatus.QUALITY_CHECK,
      FabricationStatus.READY_FOR_DELIVERY, FabricationStatus.DONE,
    ].map((status) => stageIsNearCompletion(status, SHOP))).toEqual([false, false, true, true, true]);
    // Legacy on-site history: Ready for Delivery counts as Quality Check, Assembly as Welding / Assembly.
    expect(stageIsNearCompletion(FabricationStatus.READY_FOR_DELIVERY, ON_SITE)).toBe(true);
    expect(stageIsNearCompletion(FabricationStatus.ASSEMBLY, ON_SITE)).toBe(false);
    expect(stageIsNearCompletion(undefined, SHOP)).toBe(false);
    expect(stageIsNearCompletion(FabricationStatus.QUEUED, SHOP)).toBe(false);
  });

  it('uses the slowest item of a multi-item project, and falls back to the project-level update', async () => {
    mocks.itemFind.mockReturnValue([
      { _id: 'item-a', projectId: 'p-1', title: 'Railings' }, { _id: 'item-b', projectId: 'p-1', title: 'Gate' },
      { _id: 'item-c', projectId: 'p-2', title: 'Sink' },
    ]);
    mocks.updateAggregate.mockReturnValue([
      latest('p-1', FabricationStatus.READY_FOR_DELIVERY, 'item-a'),
      latest('p-1', FabricationStatus.WELDING, 'item-b'),
      latest('p-2', FabricationStatus.QUALITY_CHECK), // older project-wide update covers item-c
      latest('p-3', FabricationStatus.QUALITY_CHECK),
    ]);
    const progress = await fabricationTrackProgress([
      { _id: 'p-1', status: ProjectStatus.FABRICATION, deliveryType: SHOP },
      { _id: 'p-2', status: ProjectStatus.FABRICATION, deliveryType: SHOP },
      { _id: 'p-3', status: ProjectStatus.FABRICATION, deliveryType: SHOP },
      { _id: 'p-4', status: ProjectStatus.PAYMENT_PENDING, deliveryType: SHOP },
    ]);

    expect(progress.get('p-1')).toMatchObject({ nearCompletion: false, currentStage: FabricationStatus.WELDING, stageIndex: 3, stageCount: 8 });
    // One % for the project: the average of its items' milestones (Ready for Delivery 90%, Welding 35%).
    expect(progress.get('p-1')?.averagePercent).toBe(63);
    expect(progress.get('p-1')?.tracks).toEqual([
      { itemId: 'item-a', title: 'Railings', currentStage: FabricationStatus.READY_FOR_DELIVERY, stageIndex: 7, stageCount: 8, progressPercent: 90, shared: false },
      { itemId: 'item-b', title: 'Gate', currentStage: FabricationStatus.WELDING, stageIndex: 3, stageCount: 8, progressPercent: 35, shared: false },
    ]);
    expect(progress.get('p-2')?.tracks).toEqual([{ itemId: 'item-c', title: 'Sink', currentStage: FabricationStatus.QUALITY_CHECK, stageIndex: 6, stageCount: 8, progressPercent: 75, shared: true }]);
    expect(progress.get('p-3')?.tracks).toEqual([{ itemId: null, title: null, currentStage: FabricationStatus.QUALITY_CHECK, stageIndex: 6, stageCount: 8, progressPercent: 75, shared: false }]);
    expect(progress.get('p-2')).toMatchObject({ nearCompletion: true, currentStage: FabricationStatus.QUALITY_CHECK, stageIndex: 6 });
    expect(progress.get('p-3')).toMatchObject({ nearCompletion: true, progressPercent: 75 });
    expect(progress.get('p-4')).toMatchObject({ nearCompletion: false, stageIndex: 0 });
    // Only started projects are looked up, cancelled items are skipped.
    expect(mocks.itemFind.mock.calls[0]![0]).toEqual({ projectId: { $in: ['p-1', 'p-2', 'p-3'] }, status: { $ne: ProjectStatus.CANCELLED } });
  });

  it('needs EVERY item at Quality Check ("parehas na stage 6"), and is 100% only when every item is Done', async () => {
    mocks.itemFind.mockReturnValue([{ _id: 'item-a', projectId: 'p-1', title: 'Railings' }, { _id: 'item-b', projectId: 'p-1', title: 'Gate' }]);
    const run = async (a: string, b: string) => {
      mocks.updateAggregate.mockReturnValue([latest('p-1', a, 'item-a'), latest('p-1', b, 'item-b')]);
      return (await fabricationTrackProgress([{ _id: 'p-1', status: ProjectStatus.FABRICATION, deliveryType: SHOP }])).get('p-1');
    };
    expect(await run(FabricationStatus.QUALITY_CHECK, FabricationStatus.WELDING)).toMatchObject({ nearCompletion: false, averagePercent: 55 });
    expect(await run(FabricationStatus.QUALITY_CHECK, FabricationStatus.QUALITY_CHECK)).toMatchObject({ nearCompletion: true, averagePercent: 75 });
    expect(await run(FabricationStatus.DONE, FabricationStatus.QUALITY_CHECK)).toMatchObject({ nearCompletion: true, averagePercent: 88 });
    expect(await run(FabricationStatus.DONE, FabricationStatus.DONE)).toMatchObject({ averagePercent: 100 });
  });

  it('reads fixed milestones: Quality Check is 75% for Delivery AND Installation; items sharing the project-level update count once', async () => {
    mocks.itemFind.mockReturnValue([
      { _id: 'item-a', projectId: 'p-1', title: 'Railings' }, { _id: 'item-b', projectId: 'p-1', title: 'Gate' },
      { _id: 'item-c', projectId: 'p-1', title: 'Grill' },
    ]);
    const run = async (deliveryType: string, rows: ReturnType<typeof latest>[]) => {
      mocks.updateAggregate.mockReturnValue(rows);
      return (await fabricationTrackProgress([{ _id: 'p-1', status: ProjectStatus.FABRICATION, deliveryType }])).get('p-1')!;
    };
    const site = DeliveryType.ON_SITE_INSTALLATION;
    const onSite = await run(site, [latest('p-1', FabricationStatus.QUALITY_CHECK)]);
    expect(onSite.tracks.map((track) => [track.progressPercent, track.shared])).toEqual([[75, true], [75, true], [75, true]]);
    expect(onSite).toMatchObject({ averagePercent: 75, progressPercent: 75, nearCompletion: true });
    expect((await run(SHOP, [latest('p-1', FabricationStatus.QUALITY_CHECK)])).averagePercent).toBe(75);
    // On-site milestones: Preparing Materials 10, Welding / Assembly 40, Finishing 65, Installation 90.
    const steps = [FabricationStatus.FABRICATION, FabricationStatus.WELDING_ASSEMBLY, FabricationStatus.FINISHING, FabricationStatus.INSTALLATION, FabricationStatus.DONE];
    const percents = [];
    for (const step of steps) percents.push((await run(site, [latest('p-1', step)])).averagePercent);
    expect(percents).toEqual([10, 40, 65, 90, 100]);
    // Two items read the project-level Welding (35%) once; Railings has its own Done (100%) -> (100 + 35) / 2.
    const shared = await run(SHOP, [latest('p-1', FabricationStatus.WELDING), latest('p-1', FabricationStatus.DONE, 'item-a')]);
    expect(shared.tracks.map((track) => track.shared)).toEqual([false, true, true]);
    expect(shared.averagePercent).toBe(68);
    expect(shared).toMatchObject({ currentStage: FabricationStatus.WELDING, progressPercent: 35, nearCompletion: false });
  });

  it('never reads 100% until every item is Done', () => {
    expect(overallFabricationPercent([...Array(199)].map(() => ({ progressPercent: 100 })).concat({ progressPercent: 90 }))).toBe(99);
    expect(overallFabricationPercent([{ progressPercent: 100 }, { progressPercent: 100 }])).toBe(100);
    expect(overallFabricationPercent([{ progressPercent: 100, shared: true }, { progressPercent: 100, shared: true }])).toBe(100);
    expect(overallFabricationPercent([])).toBe(0);
  });

  it('gives the picker % of each acceptance example (2026-12-06); every queued item counts as its own 0%', async () => {
    // One project has ONE lifecycle (Project.deliveryType; items have none), so a "Delivery item +
    // Installation item" row is checked as the same pair on each lifecycle.
    const percent = async (deliveryType: string, stages: Array<string | null>, projectLevel?: string) => {
      mocks.itemFind.mockReturnValue(stages.map((_, index) => ({ _id: `item-${index}`, projectId: 'p-1', title: `Item ${index}` })));
      mocks.updateAggregate.mockReturnValue([
        ...(projectLevel ? [latest('p-1', projectLevel)] : []),
        ...stages.flatMap((stage, index) => (stage ? [latest('p-1', stage, `item-${index}`)] : [])),
      ]);
      return (await fabricationTrackProgress([{ _id: 'p-1', status: ProjectStatus.FABRICATION, deliveryType }])).get('p-1')!;
    };
    const { QUALITY_CHECK: QC, READY_FOR_DELIVERY: RFD, INSTALLATION, DONE, WELDING } = FabricationStatus;

    // Single item: its milestone.
    expect((await percent(SHOP, [QC])).averagePercent).toBe(75);
    expect((await percent(ON_SITE, [QC])).averagePercent).toBe(75);
    // Two items: rounded average; queued (no update) = 0%.
    expect((await percent(SHOP, [QC, QC])).averagePercent).toBe(75);
    expect((await percent(ON_SITE, [QC, QC])).averagePercent).toBe(75);
    expect((await percent(SHOP, [RFD, QC])).averagePercent).toBe(83);
    expect((await percent(ON_SITE, [INSTALLATION, QC])).averagePercent).toBe(83);
    expect((await percent(SHOP, [RFD, null])).averagePercent).toBe(45);
    expect((await percent(SHOP, [QC, null])).averagePercent).toBe(38);
    expect((await percent(ON_SITE, [QC, null])).averagePercent).toBe(38);
    // Each queued item counts (no project-level update to share): (90 + 0 + 0) / 3, (75 + 0 + 0) / 3.
    const twoQueued = await percent(SHOP, [RFD, null, null]);
    expect(twoQueued.averagePercent).toBe(30);
    expect(twoQueued.tracks.map((track) => track.shared)).toEqual([false, false, false]);
    expect((await percent(SHOP, [QC, null, null])).averagePercent).toBe(25);
    expect((await percent(SHOP, [null, null])).averagePercent).toBe(0);
    // A real project-level update read by two items still counts once: (90 + 35) / 2.
    const sharedOnce = await percent(SHOP, [RFD, null, null], WELDING);
    expect(sharedOnce.tracks.map((track) => track.shared)).toEqual([false, true, true]);
    expect(sharedOnce.averagePercent).toBe(63);
    // 100 only when every item is Done; eligibility (every item at QC+) unchanged.
    expect((await percent(SHOP, [DONE, null]))).toMatchObject({ averagePercent: 50, nearCompletion: false });
    expect((await percent(SHOP, [DONE, DONE])).averagePercent).toBe(100);
    expect((await percent(SHOP, [RFD, QC])).nearCompletion).toBe(true);
  });

  it('is not near completion while an item has no update yet', async () => {
    mocks.itemFind.mockReturnValue([{ _id: 'item-a', projectId: 'p-1' }, { _id: 'item-b', projectId: 'p-1' }]);
    mocks.updateAggregate.mockReturnValue([latest('p-1', FabricationStatus.DONE, 'item-a')]);
    const progress = await fabricationTrackProgress([{ _id: 'p-1', status: ProjectStatus.FABRICATION, deliveryType: ON_SITE }]);
    expect(progress.get('p-1')).toMatchObject({ nearCompletion: false, stageIndex: 0 });
  });
});

describe('delivery / installation date', () => {
  it('accepts today or a later Monday-Saturday that is not a holiday', async () => {
    expect(manilaToday(NOW)).toBe('2026-11-18');
    await expect(assertDeliveryDateAllowed('2026-11-18', NOW)).resolves.toBeUndefined();
    await expect(assertDeliveryDateAllowed('2026-11-21', NOW)).resolves.toBeUndefined(); // Saturday
  });

  it('rejects a past date, a Sunday, a holiday, and an invalid date', async () => {
    await expect(assertDeliveryDateAllowed('2026-11-17', NOW)).rejects.toThrow('cannot be in the past');
    await expect(assertDeliveryDateAllowed('2026-11-22', NOW)).rejects.toThrow('Monday to Saturday');
    mocks.holidayFindOne.mockReturnValue({ name: 'Bonifacio Day' });
    await expect(assertDeliveryDateAllowed('2026-11-30', NOW)).rejects.toThrow('Nov 30, 2026 is a holiday (Bonifacio Day)');
    await expect(assertDeliveryDateAllowed('2026-02-30', NOW)).rejects.toThrow('valid delivery');
  });
});

describe('delivery crew overlap', () => {
  it('rejects a crew member with another delivery on the same day', async () => {
    mocks.projectFind.mockReturnValue([{ projectNumber: 'PRJ-2026-00062', deliveryCrewIds: ['mark'] }]);
    await expect(assertDeliveryCrewFree('project-1', ['lance', 'mark'], '2026-11-25')).rejects.toMatchObject({
      code: ErrorCode.DELIVERY_CREW_CONFLICT,
      message: expect.stringContaining('Mark Perkz already has a delivery on Nov 25, 2026 (PRJ-2026-00062)'),
    });
    expect(mocks.projectFind.mock.calls[0]![0]).toMatchObject({ _id: { $ne: 'project-1' }, 'deliverySchedule.date': '2026-11-25' });
  });

  it('allows the crew when nobody has a delivery that day', async () => {
    await expect(assertDeliveryCrewFree('project-1', ['lance'], '2026-11-26')).resolves.toBeUndefined();
  });
});
