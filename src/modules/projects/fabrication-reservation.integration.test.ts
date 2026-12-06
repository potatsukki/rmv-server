import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
const periodic = vi.hoisted(() => ({ tick: undefined as (() => Promise<void> | void) | undefined }));
vi.mock('../../jobs/minuteSchedule.js', () => ({ scheduleEveryMinute: (job: () => Promise<void> | void) => {
  periodic.tick = job;
  return () => { periodic.tick = undefined; };
} }));

const stubAll = vi.hoisted(() => (module: Record<string, unknown>) => Object.fromEntries(
  Object.entries(module).map(([key, value]) => [key, typeof value === 'function' ? vi.fn() : value]),
));

vi.mock('../notifications/socket.service.js', async (importOriginal) => stubAll(await importOriginal()));
vi.mock('../notifications/email.service.js', async (importOriginal) => stubAll(await importOriginal()));
vi.mock('../../config/r2.js', () => ({ r2Client: { send: vi.fn(async () => ({})) } }));
vi.mock('../../services/receipt.service.js', () => ({ generateReceiptPdf: vi.fn(async () => Buffer.from('test receipt')) }));
vi.mock('../../utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { Blueprint, FabricationUpdate, Payment, PaymentPlan, Project, ProjectItem, SlotLock, User } from '../../models/index.js';
import {
  DeliveryType, FabricationStatus, PaymentMethod, PaymentStageStatus, ProjectStatus, Role,
} from '../../utils/constants.js';
import { createFabricationUpdate } from '../fabrication/fabrication.service.js';
import { createAndSendNotification, emitRoleEvent, notifyUsers } from '../notifications/socket.service.js';
import { recordCashPayment } from '../payments/payments.service.js';
import { createUser } from '../users/users.service.js';
import { autoAssignWaitingFabricationProjects, getFabricationQueueStatus, listProjectsWaitingForFabricator } from './fabrication-auto-assign.js';
import { findFabricationTeamProblems } from './fabrication-team-audit.js';
import { assignFabricationStaff, listFabricationStaffWorkload } from './projects.service.js';

const uri = process.env.RMV_MONGO_TEST_URI;
import { startFabricationSchedule } from '../../jobs/fabricationSchedule.js';

// QA 2026-11-30 (Gene): "di makapag-assign ng fabri pag busy lahat". User decision: a manual assign
// reserves a specific fabricator, even a busy one ("isusunod siya pag bayad na"). The project waits
// for him and is his next project once paid; it is never handed to someone else. A reservation makes
// nobody busy, and the workshop rule (one project each until Quality Check) stays.
describe.runIf(Boolean(uri))('reserved fabricators and the fabrication queue (real database)', () => {
  let customerId: string;
  let salesStaffId: string;
  let engineerId: string;
  let cashierId: string;

  beforeAll(async () => {
    const target = new URL(uri!);
    if (target.hostname !== '127.0.0.1' || !/^\/rmv_(?:test|repro)/.test(target.pathname)) {
      throw new Error('Fabrication reservation tests require a throwaway local RMV MongoDB database');
    }
    await mongoose.connect(uri!);
    await mongoose.connection.dropDatabase();
    for (const model of [Project, ProjectItem, PaymentPlan, Payment, SlotLock, User]) await model.syncIndexes();
  }, 60_000);

  afterAll(async () => {
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
    }
  });

  async function addUser(name: string, role: Role, extra: Record<string, unknown> = {}) {
    const user = await User.create({ email: `${name}@example.test`, firstName: name, lastName: 'Test', roles: [role], isActive: true, ...extra });
    return String(user._id);
  }
  const fabricator = (name: string, extra: Record<string, unknown> = {}) => addUser(name, Role.FABRICATION_STAFF, extra);

  beforeEach(async () => {
    vi.clearAllMocks();
    await Promise.all(Object.values(mongoose.connection.collections).map((collection) => collection.deleteMany({})));
    customerId = await addUser('customer', Role.CUSTOMER);
    salesStaffId = await addUser('sales', Role.SALES_STAFF);
    engineerId = await addUser('engineer', Role.ENGINEER);
    cashierId = await addUser('cashier', Role.CASHIER);
  });

  async function project(projectNumber: string, status: ProjectStatus, extra: Record<string, unknown> = {}) {
    const created = await Project.create({
      title: `Railings ${projectNumber}`, projectNumber, serviceType: 'railings',
      customerId, salesStaffId, engineerIds: [engineerId],
      status, deliveryType: DeliveryType.SHOP_FABRICATED, ...extra,
    });
    await Blueprint.create({
      projectId: created._id, uploadedBy: engineerId, status: 'approved', quotationReviewStatus: 'sent_to_customer',
      version: 1, blueprintKey: `blueprints/${projectNumber}.pdf`, quotation: { total: 1000, workingDays: 5 },
    });
    return String(created._id);
  }

  /** In fabrication (the workshop) with `leadId` as lead, its latest stage already posted. */
  async function inFabrication(
    projectNumber: string,
    leadId: string,
    stage: FabricationStatus,
    assistants: string[] = [],
    extra: Record<string, unknown> = {},
  ) {
    const id = await project(projectNumber, ProjectStatus.FABRICATION, { fabricationLeadId: leadId, fabricationAssistantIds: assistants, ...extra });
    await FabricationUpdate.create({ projectId: id, status: stage, notes: `At ${stage}`, updatedBy: leadId });
    return id;
  }

  /**
   * Not started yet (payment pending). The downpayment is verified at `paidAt` or still due; a lead
   * (and assistants) set here is a team reserved before the start.
   */
  async function notStarted(projectNumber: string, options: { paidAt?: Date; leadId?: string; assistantIds?: string[] } = {}) {
    const { paidAt, leadId, assistantIds = [] } = options;
    const id = await project(projectNumber, ProjectStatus.PAYMENT_PENDING, leadId ? { fabricationLeadId: leadId, fabricationAssistantIds: assistantIds } : {});
    const stageId = `${projectNumber}-down`;
    await PaymentPlan.create({
      projectId: id, totalAmount: 1000, createdBy: cashierId,
      stages: [
        paidAt
          ? { stageId, label: 'Stage 1', percentage: 50, amount: 500, status: PaymentStageStatus.VERIFIED, amountPaid: 500, remainingBalance: 0, activatedAt: paidAt }
          : { stageId, label: 'Stage 1', percentage: 50, amount: 500, remainingBalance: 500, activatedAt: new Date() },
        { stageId: `${projectNumber}-final`, label: 'Stage 2', percentage: 50, amount: 500, remainingBalance: 500 },
      ],
    });
    if (paidAt) {
      await Payment.create({
        projectId: id, stageId, method: PaymentMethod.CASH, amountPaid: 500,
        status: PaymentStageStatus.VERIFIED, verifiedBy: cashierId, verifiedAt: paidAt,
      });
    }
    return { id, stageId };
  }

  const leadOf = async (projectId: string) => {
    const lead = (await Project.findById(projectId))?.fabricationLeadId;
    return lead ? String(lead) : null;
  };
  const statusOf = async (projectId: string) => (await Project.findById(projectId))?.status;

  const noticeTo = (userId: string, title: string) => vi.mocked(createAndSendNotification).mock.calls
    .filter(([recipient, , noticeTitle]) => String(recipient) === userId && noticeTitle === title);
  const groupNoticeTo = (userId: string, title: string) => vi.mocked(notifyUsers).mock.calls
    .filter(([recipients, , noticeTitle]) => noticeTitle === title && recipients.map(String).includes(userId));
  const teamUpdatePushed = (projectId?: string) => vi.mocked(emitRoleEvent).mock.calls
    .some(([role, event, payload]) => role === Role.ENGINEER && event === 'fabrication:team-updated'
      && (projectId === undefined || (payload as { projectId?: string })?.projectId === projectId));

  /** The workshop rule, read from the database (the check the VPS diagnose script prints). */
  async function expectNoOverlap(label: string) {
    const problems = await findFabricationTeamProblems();
    expect({ label, ...problems }).toEqual({ label, overlaps: [], doubleOnTeam: [], repeatedAutoAssign: [] });
  }

  // QA 2026-12-04 ("hindi na dapat babased … sa Due date. sa lifecycle na lamang"): the target date
  // no longer frees a fabricator. The reserved project waits until the current one reaches Quality Check.
  it('the periodic sweep never starts a paid reserved project on its target date, only once the current project reaches Quality Check', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-18T02:00:00Z'));
    let stop: (() => void) | undefined;
    try {
      const ana = await fabricator('ana');
      const current = await inFabrication('PRJ-2026-09001', ana, FabricationStatus.FINISHING, [], {
        estimatedCompletionDate: new Date('2026-11-22T17:00:00+08:00'),
      });
      const reserved = await notStarted('PRJ-2026-09002', { leadId: ana, paidAt: new Date('2026-11-17T02:00:00Z') });
      stop = await startFabricationSchedule();
      expect(await statusOf(reserved.id)).toBe(ProjectStatus.PAYMENT_PENDING);
      vi.setSystemTime(new Date('2026-11-21T16:00:00Z')); // Midnight Nov 22: the target calendar date.
      await periodic.tick!();
      expect(await statusOf(reserved.id)).toBe(ProjectStatus.PAYMENT_PENDING);
      vi.setSystemTime(new Date('2026-11-30T16:00:00Z')); // A week late: still in Finishing, still waits.
      await periodic.tick!();
      expect(await statusOf(reserved.id)).toBe(ProjectStatus.PAYMENT_PENDING);
      await expectNoOverlap('target date passed, still finishing');

      await createFabricationUpdate({ projectId: current, status: FabricationStatus.QUALITY_CHECK, notes: 'Checked' }, ana, [Role.FABRICATION_STAFF]);
      expect(await statusOf(reserved.id)).toBe(ProjectStatus.FABRICATION);
      expect(await leadOf(reserved.id)).toBe(ana);
      await expectNoOverlap('started at Quality Check');
    } finally {
      stop?.();
      vi.useRealTimers();
    }
  });

  // 2026-12-04: nobody free → the paid project is reserved at once for the busy fabricator whose
  // current project is furthest along (lifecycle %), whatever its target date; it starts when every
  // item of that project reaches Quality Check.
  it('reserves each paid project for the busy fabricator furthest along, then starts it at Quality Check, not on a date', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-02T02:00:00Z'));
    try {
      const juan = await fabricator('juan');
      const pedro = await fabricator('pedro');
      await fabricator('away', { availabilityStatus: 'on_leave' });
      // Pedro's date is nearer, but Juan's project is further along (Finishing 65% vs Welding 35%, fixed milestones).
      await inFabrication('PRJ-2026-01001', pedro, FabricationStatus.WELDING, [], { estimatedCompletionDate: new Date('2026-12-10T17:00:00+08:00') });
      const juansCurrent = await inFabrication('PRJ-2026-01002', juan, FabricationStatus.FINISHING, [], { estimatedCompletionDate: new Date('2026-12-18T17:00:00+08:00') });
      const p1 = await notStarted('PRJ-2026-01003', { paidAt: new Date('2026-12-01T02:00:00Z') });
      const p2 = await notStarted('PRJ-2026-01004', { paidAt: new Date('2026-12-01T03:00:00Z') });
      const p3 = await notStarted('PRJ-2026-01005', { paidAt: new Date('2026-12-01T04:00:00Z') });

      await expect(autoAssignWaitingFabricationProjects('sweep')).resolves.toBe(2);
      expect([await leadOf(p1.id), await statusOf(p1.id)]).toEqual([juan, ProjectStatus.PAYMENT_PENDING]);
      expect([await leadOf(p2.id), await statusOf(p2.id)]).toEqual([pedro, ProjectStatus.PAYMENT_PENDING]);
      expect(await leadOf(p3.id)).toBeNull(); // each already has a paid next project
      const juanNotice = noticeTo(juan, 'Auto-assigned as Lead')[0];
      expect(String(juanNotice?.[3])).toContain('PRJ-2026-01002 is the furthest along (65% complete)');
      expect(String(juanNotice?.[3])).toContain('when PRJ-2026-01002 reaches Quality Check');
      expect(groupNoticeTo(engineerId, 'Fabrication Team Assigned Automatically')).toHaveLength(2);
      expect(teamUpdatePushed(p1.id)).toBe(true);
      expect(await getFabricationQueueStatus(p1.id)).toMatchObject({
        kind: 'reserved', paid: true, lead: { staffId: juan }, blocking: { projectNumber: 'PRJ-2026-01002', progressPercent: 65 },
      });
      await expectNoOverlap('reserved by progress');

      // Pedro's target date passes while still in Welding: nothing starts, nothing is assigned twice.
      vi.setSystemTime(new Date('2026-12-11T02:00:00Z'));
      await expect(autoAssignWaitingFabricationProjects('sweep')).resolves.toBe(0);
      expect(await statusOf(p2.id)).toBe(ProjectStatus.PAYMENT_PENDING);

      // Juan's project reaches Quality Check: his reserved project starts, and P3 is reserved for
      // him as his next one (he has no paid next project now; Pedro still has P2).
      await createFabricationUpdate({ projectId: juansCurrent, status: FabricationStatus.QUALITY_CHECK, notes: 'Checked' }, juan, [Role.FABRICATION_STAFF]);
      expect(await statusOf(p1.id)).toBe(ProjectStatus.FABRICATION);
      expect(await statusOf(p2.id)).toBe(ProjectStatus.PAYMENT_PENDING);
      expect(await leadOf(p3.id)).toBe(juan);
      await expectNoOverlap('started at Quality Check');
    } finally {
      vi.useRealTimers();
    }
  });

  it('moves a system reservation to someone who becomes free first, but never a reservation made by hand', async () => {
    const juan = await fabricator('juan');
    const pedro = await fabricator('pedro');
    const rey = await fabricator('rey');
    await inFabrication('PRJ-2026-02001', juan, FabricationStatus.FINISHING, [], { estimatedCompletionDate: new Date('2099-01-10T17:00:00+08:00') });
    const pedrosCurrent = await inFabrication('PRJ-2026-02002', pedro, FabricationStatus.WELDING, [], { estimatedCompletionDate: new Date('2099-01-18T17:00:00+08:00') });
    await inFabrication('PRJ-2026-02003', rey, FabricationStatus.CUTTING, [], { estimatedCompletionDate: new Date('2099-01-25T17:00:00+08:00') });
    const auto = await notStarted('PRJ-2026-02004', { paidAt: new Date('2026-12-01T02:00:00Z') });
    await expect(autoAssignWaitingFabricationProjects('sweep')).resolves.toBe(1);
    expect(await leadOf(auto.id)).toBe(juan);
    // The engineer reserves Rey by hand for another paid project.
    const manual = await notStarted('PRJ-2026-02005', { paidAt: new Date('2026-12-01T03:00:00Z') });
    await assignFabricationStaff(manual.id, { fabricationLeadId: rey, fabricationAssistantIds: [], expectedLeadId: null, expectedAssistantIds: [] }, engineerId);
    expect(await leadOf(manual.id)).toBe(rey);
    vi.mocked(createAndSendNotification).mockClear();
    vi.mocked(notifyUsers).mockClear();

    // Pedro reaches Quality Check before Juan (who was further along): the system reservation moves to him
    // and starts at once. Rey's reservation (by hand) stays with Rey.
    for (const status of [FabricationStatus.ASSEMBLY, FabricationStatus.FINISHING, FabricationStatus.QUALITY_CHECK]) {
      await createFabricationUpdate({ projectId: pedrosCurrent, status, notes: status }, pedro, [Role.FABRICATION_STAFF]);
    }
    expect([await leadOf(auto.id), await statusOf(auto.id)]).toEqual([pedro, ProjectStatus.FABRICATION]);
    expect([await leadOf(manual.id), await statusOf(manual.id)]).toEqual([rey, ProjectStatus.PAYMENT_PENDING]);
    expect(noticeTo(pedro, 'Reserved Project Moved to You')).toHaveLength(1);
    expect(groupNoticeTo(juan, 'Fabrication Assignment Changed')).toHaveLength(1);
    expect(groupNoticeTo(engineerId, 'Fabrication Team Assigned Automatically')).toHaveLength(1);
    await expectNoOverlap('auto reservation moved');

    // Running again moves nothing back and assigns nothing twice.
    await expect(autoAssignWaitingFabricationProjects('sweep')).resolves.toBe(0);
    expect(await leadOf(auto.id)).toBe(pedro);
  });

  it("Gene's case: fabricators reserved on unpaid projects are free for paid work and keep their reservation", async () => {
    const ana = await fabricator('ana');
    const ben = await fabricator('ben');
    const { id: reservedA } = await notStarted('PRJ-2026-00001', { leadId: ana });
    await notStarted('PRJ-2026-00002', { leadId: ben });
    const { id: paid } = await notStarted('PRJ-2026-00003', { paidAt: new Date('2026-11-29T02:00:00Z') });

    const anaRow = (await listFabricationStaffWorkload()).find((member) => member._id === ana);
    expect(anaRow).toMatchObject({ teamStatus: 'free', workloadStatus: 'available', activeProjectCount: 0 });
    expect(anaRow?.reservedProjects).toEqual([expect.objectContaining({ projectNumber: 'PRJ-2026-00001', paid: false, role: 'lead' })]);

    await expect(autoAssignWaitingFabricationProjects('test')).resolves.toBe(1);
    expect(await leadOf(paid)).toBe(ana);
    expect(await statusOf(paid)).toBe(ProjectStatus.FABRICATION);
    // Her reservation stays: it becomes her next project once it is paid.
    expect(await leadOf(reservedA)).toBe(ana);
    await expectNoOverlap('unpaid reservations');
  });

  it('lets the engineer reserve a busy fabricator; the paid project waits for him and starts when his project reaches Quality Check', async () => {
    const andrew = await fabricator('andrew');
    await fabricator('cy'); // free, but must never take Andrew's reserved project
    const current = await inFabrication('PRJ-2026-00001', andrew, FabricationStatus.FINISHING);
    const { id: reserved } = await notStarted('PRJ-2026-00002', { paidAt: new Date('2026-11-29T02:00:00Z') });

    const saved = await assignFabricationStaff(reserved, { fabricationLeadId: andrew, fabricationAssistantIds: [], expectedLeadId: null, expectedAssistantIds: [] }, engineerId);
    expect(String(saved.fabricationLeadId)).toBe(andrew);
    expect(await statusOf(reserved)).toBe(ProjectStatus.PAYMENT_PENDING);
    expect((await listProjectsWaitingForFabricator()).map((item) => String(item._id))).not.toContain(reserved);
    expect(noticeTo(andrew, 'Fabrication Assignment').some(([, , , message]) => String(message).includes('PRJ-2026-00001'))).toBe(true);

    await autoAssignWaitingFabricationProjects('sweep');
    expect(await leadOf(reserved)).toBe(andrew);
    expect(await statusOf(reserved)).toBe(ProjectStatus.PAYMENT_PENDING);
    await expect(createFabricationUpdate({ projectId: reserved, status: FabricationStatus.MATERIAL_PREP, notes: 'Too early' }, andrew, [Role.FABRICATION_STAFF]))
      .rejects.toMatchObject({ code: 'FABRICATION_NOT_IN_PHASE', message: expect.stringContaining('PRJ-2026-00001') });

    vi.mocked(emitRoleEvent).mockClear();
    await createFabricationUpdate({ projectId: current, status: FabricationStatus.QUALITY_CHECK, notes: 'Checked' }, andrew, [Role.FABRICATION_STAFF]);
    const started = await Project.findById(reserved);
    expect(started?.status).toBe(ProjectStatus.FABRICATION);
    expect(String(started?.fabricationLeadId)).toBe(andrew);
    expect(groupNoticeTo(andrew, 'Fabrication Updates Unlocked')).toHaveLength(1);
    expect(groupNoticeTo(customerId, 'Fabrication Updates Unlocked')).toHaveLength(1);
    expect(teamUpdatePushed(reserved)).toBe(true);
    await expectNoOverlap('reserved busy lead');
  });

  it('keeps a reservation paid while its lead is busy for him, then starts it before an older project in line', async () => {
    const andrew = await fabricator('andrew');
    const current = await inFabrication('PRJ-2026-00001', andrew, FabricationStatus.FINISHING);
    const { id: olderInLine } = await notStarted('PRJ-2026-00002', { paidAt: new Date('2026-11-20T02:00:00Z') });
    const { id: reserved, stageId } = await notStarted('PRJ-2026-00003', { leadId: andrew });

    await recordCashPayment(stageId, 500, cashierId);
    expect(await statusOf(reserved)).toBe(ProjectStatus.PAYMENT_PENDING);
    expect(await leadOf(reserved)).toBe(andrew); // never released to someone else
    expect(noticeTo(andrew, 'Reserved Project Paid')).toHaveLength(1);
    expect(noticeTo(customerId, 'Fabrication Scheduled')).toHaveLength(1);
    expect(groupNoticeTo(engineerId, 'Waiting for the Reserved Fabricator')).toHaveLength(1);
    expect(teamUpdatePushed(reserved)).toBe(true);
    await expectNoOverlap('paid while the lead is busy');

    await createFabricationUpdate({ projectId: current, status: FabricationStatus.QUALITY_CHECK, notes: 'Checked' }, andrew, [Role.FABRICATION_STAFF]);
    expect(await statusOf(reserved)).toBe(ProjectStatus.FABRICATION);
    // The older project in line only now gets Andrew, as his NEXT project (furthest along,
    // 2026-12-04): it waits for him instead of starting before his reservation.
    expect([await leadOf(olderInLine), await statusOf(olderInLine)]).toEqual([andrew, ProjectStatus.PAYMENT_PENDING]);
    await autoAssignWaitingFabricationProjects('sweep');
    expect(await statusOf(olderInLine)).toBe(ProjectStatus.PAYMENT_PENDING);
    await expectNoOverlap('reserved project first');
  });

  it('starts a reservation as soon as it is paid when its lead is free, and takes a busy assistant off with a notice', async () => {
    const andrew = await fabricator('andrew');
    const cy = await fabricator('cy');
    const dee = await fabricator('dee');
    await inFabrication('PRJ-2026-00001', cy, FabricationStatus.WELDING);
    const { id: reserved, stageId } = await notStarted('PRJ-2026-00002', { leadId: andrew, assistantIds: [cy, dee] });

    await recordCashPayment(stageId, 500, cashierId);
    const started = await Project.findById(reserved);
    expect(started?.status).toBe(ProjectStatus.FABRICATION);
    expect(started?.fabricationAssistantIds.map(String)).toEqual([dee]);
    expect(noticeTo(cy, 'Fabrication Assignment Changed').some(([, , , message]) => String(message).includes('PRJ-2026-00001'))).toBe(true);
    await expectNoOverlap('busy assistant dropped');
  });

  it('never fails a payment while the team is locked at that moment; the next sweep starts the project once', async () => {
    const andrew = await fabricator('andrew');
    const { id: reserved, stageId } = await notStarted('PRJ-2026-00001', { leadId: andrew });
    // Another team change holds Andrew's fabricator lock right now.
    await SlotLock.create({
      date: 'all-dates', slotCode: 'fabricator-team', salesId: andrew.toLowerCase(),
      lockedBy: engineerId, confirmed: false, expiresAt: new Date(Date.now() + 60_000),
    });

    await expect(recordCashPayment(stageId, 500, cashierId)).resolves.toBeDefined();
    expect(await statusOf(reserved)).toBe(ProjectStatus.PAYMENT_PENDING);

    await SlotLock.deleteMany({});
    await autoAssignWaitingFabricationProjects('sweep');
    expect(await statusOf(reserved)).toBe(ProjectStatus.FABRICATION);
    await autoAssignWaitingFabricationProjects('sweep');
    expect(groupNoticeTo(customerId, 'Fabrication Updates Unlocked')).toHaveLength(1);
    expect(groupNoticeTo(andrew, 'Fabrication Updates Unlocked')).toHaveLength(1);
  });

  it('still refuses a busy fabricator on a project in the workshop, and a busy assistant on a reservation', async () => {
    const ana = await fabricator('ana');
    const ben = await fabricator('ben');
    const inWorkshop = await inFabrication('PRJ-2026-00001', ana, FabricationStatus.WELDING);
    await inFabrication('PRJ-2026-00002', ben, FabricationStatus.WELDING);
    await expect(assignFabricationStaff(inWorkshop, { fabricationLeadId: ben, fabricationAssistantIds: [], expectedLeadId: ana, expectedAssistantIds: [] }, engineerId))
      .rejects.toThrow('ben Test is still on PRJ-2026-00002 (Lead)');

    // On a reservation only the lead may be busy: Ana is accepted, Ben as an assistant is not.
    const { id: reserved } = await notStarted('PRJ-2026-00003', { paidAt: new Date('2026-11-29T02:00:00Z') });
    await expect(assignFabricationStaff(reserved, { fabricationLeadId: ana, fabricationAssistantIds: [ben], expectedLeadId: null, expectedAssistantIds: [] }, engineerId))
      .rejects.toThrow(/^ben Test is still on PRJ-2026-00002 \(Lead\)\./);
    expect(await leadOf(reserved)).toBeNull();
  });

  it('gives a new fabricator account the first paid project in line at once and reloads every open picker', async () => {
    const ana = await fabricator('ana');
    await inFabrication('PRJ-2026-00001', ana, FabricationStatus.WELDING);
    const { id: inLine } = await notStarted('PRJ-2026-00002', { paidAt: new Date('2026-11-29T02:00:00Z') });
    const adminId = await addUser('admin', Role.ADMIN);

    vi.mocked(emitRoleEvent).mockClear();
    const created = await createUser({ email: 'newfab@example.test', password: 'Temp-Pass-123', firstName: 'New', lastName: 'Fab', roles: [Role.FABRICATION_STAFF] }, adminId);
    expect(await leadOf(inLine)).toBe(String(created.id));
    expect(await statusOf(inLine)).toBe(ProjectStatus.FABRICATION);
    expect(teamUpdatePushed()).toBe(true);

    // Nobody waits now: the new person still shows up in every open picker at once.
    vi.mocked(emitRoleEvent).mockClear();
    await createUser({ email: 'second@example.test', password: 'Temp-Pass-123', firstName: 'Second', lastName: 'Fab', roles: [Role.FABRICATION_STAFF] }, adminId);
    const pushedRoles = vi.mocked(emitRoleEvent).mock.calls
      .filter(([, event, payload]) => event === 'fabrication:team-updated' && (payload as { staffChanged?: boolean })?.staffChanged === true)
      .map(([role]) => role);
    expect(pushedRoles).toEqual(expect.arrayContaining([Role.ADMIN, Role.ENGINEER, Role.FABRICATION_STAFF]));
  });

  it('tells the engineer the place in line and who finishes next, and where a reservation stands for its lead', async () => {
    const ana = await fabricator('ana');
    const ben = await fabricator('ben');
    await inFabrication('PRJ-2026-00001', ana, FabricationStatus.FINISHING, [], { estimatedCompletionDate: new Date('2099-01-03T00:00:00Z') });
    await inFabrication('PRJ-2026-00002', ben, FabricationStatus.WELDING, [], { estimatedCompletionDate: new Date('2099-01-01T00:00:00Z') });
    const { id: first } = await notStarted('PRJ-2026-00003', { paidAt: new Date('2026-11-20T02:00:00Z') });
    const { id: second } = await notStarted('PRJ-2026-00004', { paidAt: new Date('2026-11-21T02:00:00Z') });
    const { id: unpaid } = await notStarted('PRJ-2026-00005');
    // Ben already has a paid reservation waiting for him, so he is not the next one for the line.
    const { id: bensNext } = await notStarted('PRJ-2026-00006', { leadId: ben, paidAt: new Date('2026-11-22T02:00:00Z') });

    expect(await getFabricationQueueStatus(second)).toMatchObject({
      kind: 'general', position: 2, total: 2,
      nextFree: { staffId: ana, name: 'ana Test', canTakeNow: false, project: { projectNumber: 'PRJ-2026-00001', currentStage: FabricationStatus.FINISHING } },
    });
    expect(await getFabricationQueueStatus(unpaid)).toMatchObject({ kind: 'none' });
    expect(await getFabricationQueueStatus(bensNext)).toMatchObject({
      kind: 'reserved', paid: true, position: 1, total: 1,
      lead: { staffId: ben, name: 'ben Test' },
      blocking: { projectNumber: 'PRJ-2026-00002', currentStage: FabricationStatus.WELDING },
    });

    // The first project in line reserves Ana: the second moves up, and nobody else is next for it.
    vi.mocked(emitRoleEvent).mockClear();
    await assignFabricationStaff(first, { fabricationLeadId: ana, fabricationAssistantIds: [], expectedLeadId: null, expectedAssistantIds: [] }, engineerId);
    expect(teamUpdatePushed()).toBe(true);
    expect(await getFabricationQueueStatus(second)).toMatchObject({ kind: 'general', position: 1, total: 1, nextFree: null });
    expect(await getFabricationQueueStatus(first)).toMatchObject({ kind: 'reserved', paid: true, lead: { staffId: ana } });

    // An unpaid reservation waits for the payment first; a lead on leave is shown so the engineer can change it.
    await User.updateOne({ _id: ben }, { $set: { availabilityStatus: 'on_leave' } });
    await assignFabricationStaff(unpaid, { fabricationLeadId: ben, fabricationAssistantIds: [], expectedLeadId: null, expectedAssistantIds: [] }, engineerId);
    expect(await getFabricationQueueStatus(unpaid)).toMatchObject({
      kind: 'reserved', paid: false, position: null, lead: { staffId: ben, availability: 'on_leave' },
      blocking: { projectNumber: 'PRJ-2026-00002' },
    });
  });
});
