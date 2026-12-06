import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fabUpdateAggregate = vi.hoisted(() => vi.fn());
const fabUpdateFindOne = vi.hoisted(() => vi.fn());
const mocks = vi.hoisted(() => ({
  openDesignFee: vi.fn(),
  appointmentFindById: vi.fn(),
  appointmentCreate: vi.fn(),
  projectFindOne: vi.fn(),
  projectFindById: vi.fn(),
  projectFindOneAndUpdate: vi.fn(),
  projectUpdateOne: vi.fn(),
  projectCreate: vi.fn(),
  projectFind: vi.fn(),
  userFindOne: vi.fn(),
  userFind: vi.fn(),
  auditCreate: vi.fn(),
  reportFindOne: vi.fn(),
  reportFind: vi.fn(),
  projectItemCreate: vi.fn(),
  projectItemFindOneAndUpdate: vi.fn(),
  projectItemFindOne: vi.fn(),
  projectItemFind: vi.fn(),
  projectItemUpdateMany: vi.fn(),
  blueprintFindOne: vi.fn(),
  paymentPlanFindOne: vi.fn(),
  paymentPlanFind: vi.fn(),
  paymentPlanInsertMany: vi.fn(),
  generateProjectNumber: vi.fn(),
  prepareOcularSchedule: vi.fn(),
  resolveOcularVisitData: vi.fn(),
  syncSalesNotes: vi.fn(),
}));

vi.mock('../../models/index.js', () => ({
  Project: { findOne: mocks.projectFindOne, findById: mocks.projectFindById, findOneAndUpdate: mocks.projectFindOneAndUpdate, updateOne: mocks.projectUpdateOne, create: mocks.projectCreate, find: mocks.projectFind },
  ProjectItem: {
    create: mocks.projectItemCreate,
    findOneAndUpdate: mocks.projectItemFindOneAndUpdate,
    findOne: mocks.projectItemFindOne,
    find: mocks.projectItemFind,
    updateMany: mocks.projectItemUpdateMany,
  },
  Appointment: { findById: mocks.appointmentFindById, create: mocks.appointmentCreate },
  User: { findOne: mocks.userFindOne, find: mocks.userFind },
  AuditLog: { create: mocks.auditCreate },
  VisitReport: { findOne: mocks.reportFindOne, find: mocks.reportFind },
  FabricationUpdate: {
    aggregate: (...args: unknown[]) => fabUpdateAggregate(...args),
    findOne: (...args: unknown[]) => fabUpdateFindOne(...args),
  },
}));
vi.mock('../../models/Payment.js', () => ({ PaymentPlan: { findOne: mocks.paymentPlanFindOne, find: mocks.paymentPlanFind, insertMany: mocks.paymentPlanInsertMany } }));
vi.mock('../../models/Blueprint.js', () => ({ Blueprint: { findOne: mocks.blueprintFindOne } }));
vi.mock('../notifications/socket.service.js', () => ({
  createAndSendNotification: vi.fn(), notifyRole: vi.fn(),
  notifyBookingAgents: vi.fn(), notifyRoleExcept: vi.fn(), notifyUsers: vi.fn(),
}));
vi.mock('../../services/contract.service.js', () => ({ generateAndUploadContract: vi.fn() }));
const realtimeMocks = vi.hoisted(() => ({ emitPaymentStages: vi.fn() }));
vi.mock('../reports/payment-stages-realtime.js', () => ({ emitPaymentStagesUpdated: realtimeMocks.emitPaymentStages }));
vi.mock('../uploads/upload.service.js', () => ({
  generateDownloadUrl: vi.fn(), verifyFileExists: vi.fn(),
}));
vi.mock('../../utils/logger.js', () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } }));
vi.mock('../config/config.service.js', () => ({ getInstallmentConfig: vi.fn() }));
vi.mock('./design-fee.service.js', () => ({
  openDesignFee: mocks.openDesignFee,
  markDesignFeeNotCharged: vi.fn(),
  applyFeeCreditsToNewPlans: vi.fn(async (_projectId: unknown, plans: unknown[]) => plans),
}));
vi.mock('../../utils/projectNumber.js', () => ({ generateProjectNumber: mocks.generateProjectNumber }));
vi.mock('../fabrication/fabrication.service.js', () => ({ seedFabricationItems: vi.fn() }));
vi.mock('../appointments/appointments.service.js', () => ({
  prepareProjectOcularSchedule: mocks.prepareOcularSchedule,
  resolveOcularVisitData: mocks.resolveOcularVisitData,
}));
vi.mock('../../services/sales-notes.service.js', () => ({ syncAppointmentSalesNotes: mocks.syncSalesNotes }));
const scheduling = vi.hoisted(() => ({
  assertFabricatorsFree: vi.fn(), assertDeliveryDateAllowed: vi.fn(), assertDeliveryCrewFree: vi.fn(),
  computeRoute: vi.fn(), acquireStaffLock: vi.fn(), isDeliveryDateUnlocked: vi.fn(),
}));
vi.mock('../appointments/sales-day-lock.js', () => ({
  withSalesDayLocks: (fn: (locks: { held: [] }) => Promise<unknown>) => fn({ held: [] }),
  acquireStaffLock: scheduling.acquireStaffLock,
}));
vi.mock('./fabrication-scheduling.js', async (importActual) => ({
  ...(await importActual<typeof import('./fabrication-scheduling.js')>()),
  assertFabricatorsFree: scheduling.assertFabricatorsFree,
  assertDeliveryDateAllowed: scheduling.assertDeliveryDateAllowed,
  assertDeliveryCrewFree: scheduling.assertDeliveryCrewFree,
  isDeliveryDateUnlocked: scheduling.isDeliveryDateUnlocked,
}));
vi.mock('../maps/maps.service.js', () => ({ computeRoute: scheduling.computeRoute }));
const autoAssignTrigger = vi.hoisted(() => vi.fn());
vi.mock('./fabrication-auto-assign-trigger.js', () => ({ triggerFabricationAutoAssign: autoAssignTrigger }));

import { assignDeliveryCrew, assignEngineers, assignFabricationStaff, autoAssignFabricationLead, autoSendOcularProjectForReview, confirmInstallation, createProject, finalizeOcularProject, listFabricationStaffWorkload, markOcularDone, scheduleProjectOcular, selectPaymentPlan, transitionProject, updateFabricationAssistants, uploadSignedContract, updateProject } from './projects.service.js';
import { verifyFileExists } from '../uploads/upload.service.js';
import { scheduleProjectOcularSchema } from './projects.validation.js';
import { createAndSendNotification, notifyUsers } from '../notifications/socket.service.js';
import { AppointmentStatus, AuditAction, ContractStatus, DeliveryType, ProjectStatus, Role, StaffAvailabilityStatus } from '../../utils/constants.js';

const customerId = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const site = { lat: 14.2, lng: 121.1 };
const siteData = {
  latitude: site.lat,
  longitude: site.lng,
  formattedAddress: 'Calamba, Laguna',
  customerLocation: site,
  distanceKm: 40,
  ocularFee: 900,
  ocularFeeBreakdown: { isWithinNCR: false, total: 900 },
};
const appointmentId = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const actorId = 'cccccccccccccccccccccccc';

/** A query whose `.select()` can be awaited directly or through `.lean()`. */
function rowsQuery(rows: unknown[]) {
  const result = Object.assign(Promise.resolve(rows), { lean: async () => rows });
  return { select: vi.fn(() => result), sort: vi.fn(() => ({ lean: async () => rows })) };
}
const input = {
  customerId,
  title: 'Kitchen counter',
  serviceType: 'countertops',
  description: 'Counter with two shelves',
  siteAddress: '123 Project Street',
  quantity: 2,
  measurements: { length: 120, width: 60, unit: 'cm' },
  materialType: 'Stainless steel 304',
  finishColor: 'Brushed',
  notes: 'Use project measurements',
  contractFileKey: 'contracts/signed-contract.pdf',
};

describe('finalizeOcularProject', () => {
  let draft: Record<string, any>;
  let reports: Record<string, any>[];

  beforeEach(() => {
    vi.resetAllMocks();
    draft = {
      _id: 'project-1', customerId, salesStaffId: actorId,
      projectNumber: 'RMV-2026-0001', ocularAppointmentId: 'ocular-1',
      status: ProjectStatus.DRAFT, contractStatus: ContractStatus.MISSING,
      serviceType: 'gates', serviceTypes: ['gates'], initialDesignKeys: [],
      engineerIds: [], save: vi.fn(),
    };
    reports = [{
      _id: 'report-1', serviceType: 'gates', visitType: 'ocular', status: 'submitted',
      materials: 'Original ocular material', lineItems: [{ label: 'Gate', quantity: 1 }],
      linkedProjectId: 'project-1', save: vi.fn(),
    }];
    mocks.projectFindById.mockResolvedValue(draft);
    mocks.projectFindOneAndUpdate.mockImplementation(async (_filter, update) => Object.assign(draft, update.$set));
    mocks.appointmentFindById.mockResolvedValue({ _id: 'ocular-1', status: AppointmentStatus.COMPLETED });
    mocks.reportFind.mockReturnValue({ sort: vi.fn().mockResolvedValue(reports) });
    mocks.projectItemFindOneAndUpdate.mockImplementation(async (_filter, update) => ({ _id: 'item-1', ...update.$set, save: vi.fn() }));
    vi.mocked(verifyFileExists).mockResolvedValue(true);
  });

  it('creates the final project on the same record and keeps sales edits in the primary item', async () => {
    const project = await finalizeOcularProject('project-1', { ...input, serviceType: 'gates' }, actorId, [Role.SALES_STAFF]);
    expect(project).toMatchObject({
      _id: 'project-1', projectNumber: 'RMV-2026-0001',
      status: ProjectStatus.SUBMITTED, contractStatus: ContractStatus.UPLOADED,
      contractFileKey: input.contractFileKey, materialType: input.materialType,
    });
    expect(mocks.projectCreate).not.toHaveBeenCalled();
    expect(mocks.appointmentCreate).not.toHaveBeenCalled();
    expect(mocks.projectItemFindOneAndUpdate).toHaveBeenLastCalledWith(
      { projectId: 'project-1', serviceType: 'gates' },
      expect.objectContaining({ $set: expect.objectContaining({ materials: input.materialType }) }),
      { upsert: true, new: true },
    );
    expect(reports[0].materials).toBe('Original ocular material');
  });

  it.each(['Customer wants grade 316.', ''])('keeps the shared sales notes when finalizing (%s)', async (initialDesignNotes) => {
    reports[0].initialDesignNotes = 'Earlier consultation notes';
    const project = await finalizeOcularProject('project-1', { ...input, initialDesignNotes }, actorId, [Role.SALES_STAFF]);
    expect(project.initialDesignNotes).toBe(initialDesignNotes);
    expect(mocks.syncSalesNotes).toHaveBeenCalledWith('ocular-1', initialDesignNotes);
    expect(mocks.projectItemUpdateMany).toHaveBeenLastCalledWith({ projectId: 'project-1' }, { $set: { initialDesignNotes } });
  });

  it.each([AppointmentStatus.REQUESTED, AppointmentStatus.CONFIRMED, AppointmentStatus.CANCELLED])('rejects finalization while the ocular is %s', async (status) => {
    mocks.appointmentFindById.mockResolvedValue({ _id: 'ocular-1', status });
    await expect(finalizeOcularProject('project-1', input, actorId, [Role.SALES_STAFF])).rejects.toThrow('Complete the ocular visit');
    expect(draft.save).not.toHaveBeenCalled();
  });

  it('saves the details sales entered for the other ocular items', async () => {
    reports.push({ _id: 'report-2', serviceType: 'kitchen_cabinet', visitType: 'ocular', status: 'submitted', linkedProjectId: 'project-1', save: vi.fn() });

    await finalizeOcularProject('project-1', {
      ...input,
      serviceType: 'gates',
      additionalItems: [{ serviceType: 'kitchen_cabinet', materials: 'SS 304', photoKeys: ['visit-photos/cabinet.jpg'] }],
    }, actorId, [Role.SALES_STAFF]);

    expect(mocks.projectItemFindOneAndUpdate).toHaveBeenCalledWith(
      { projectId: 'project-1', serviceType: 'kitchen_cabinet' },
      { $set: expect.objectContaining({ materials: 'SS 304', mediaKeys: ['visit-photos/cabinet.jpg'] }) },
      { new: true },
    );
    expect(draft).not.toHaveProperty('additionalItems');
  });

  it('requires every ocular report to be submitted', async () => {
    reports.push({ _id: 'report-2', serviceType: 'railings', status: 'draft' });
    await expect(finalizeOcularProject('project-1', input, actorId, [Role.SALES_STAFF])).rejects.toThrow('Submit all ocular reports');
    expect(draft.save).not.toHaveBeenCalled();
  });

  it('requires a signed contract', async () => {
    await expect(finalizeOcularProject('project-1', { ...input, contractFileKey: undefined }, actorId, [Role.SALES_STAFF])).rejects.toThrow('upload the signed contract');
    expect(draft.save).not.toHaveBeenCalled();
  });

  it('rejects an unverified contract before changing the pending record', async () => {
    vi.mocked(verifyFileExists).mockResolvedValue(false);
    await expect(finalizeOcularProject('project-1', input, actorId, [Role.SALES_STAFF])).rejects.toThrow('could not be verified');
    expect(draft.status).toBe(ProjectStatus.DRAFT);
    expect(draft.save).not.toHaveBeenCalled();
  });

  it('rejects another sales staff and a customer change', async () => {
    await expect(finalizeOcularProject('project-1', input, 'another-sales', [Role.SALES_STAFF])).rejects.toThrow('Only the assigned sales staff');
    await expect(finalizeOcularProject('project-1', { ...input, customerId: appointmentId }, actorId, [Role.SALES_STAFF])).rejects.toThrow('customer cannot be changed');
    expect(draft.save).not.toHaveBeenCalled();
  });

  it('rejects a repeat finalization', async () => {
    draft.status = ProjectStatus.SUBMITTED;
    await expect(finalizeOcularProject('project-1', input, actorId, [Role.SALES_STAFF])).rejects.toThrow('no longer pending');
    expect(draft.save).not.toHaveBeenCalled();
  });

  it('rejects a competing finalization without updating items twice', async () => {
    mocks.projectFindOneAndUpdate.mockResolvedValue(null);
    await expect(finalizeOcularProject('project-1', input, actorId, [Role.SALES_STAFF])).rejects.toThrow('no longer pending');
    expect(mocks.projectItemFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it('keeps Pending Ocular out of engineering even if a contract was uploaded early', async () => {
    draft.contractStatus = ContractStatus.UPLOADED;
    await expect(assignEngineers('project-1', { engineerIds: ['engineer-1'] }, actorId)).rejects.toThrow('Complete the pending ocular project');
    await expect(transitionProject('project-1', { status: ProjectStatus.SUBMITTED }, actorId)).rejects.toThrow('Complete the pending ocular project');
    expect(draft.save).not.toHaveBeenCalled();
  });

  it('uploads the signed contract on a For Ocular project without sending it for review', async () => {
    draft.ocularAppointmentId = undefined;
    const chain: any = {
      sort: () => chain,
      populate: () => chain,
      lean: () => Promise.resolve([]),
      then: (resolve: (value: unknown[]) => unknown) => Promise.resolve([]).then(resolve),
    };
    mocks.projectItemFind.mockReturnValue(chain);
    mocks.reportFind.mockReturnValue({ sort: vi.fn().mockResolvedValue([]) });

    await uploadSignedContract('project-1', { contractFileKey: input.contractFileKey }, actorId, [Role.SALES_STAFF]);

    expect(draft.status).toBe(ProjectStatus.DRAFT);
    expect(draft.contractStatus).toBe(ContractStatus.UPLOADED);
    expect(draft.save).toHaveBeenCalled();
    expect(mocks.projectItemUpdateMany).not.toHaveBeenCalled();
  });
});

describe('markOcularDone', () => {
  let draft: Record<string, any>;
  let reports: Record<string, any>[];

  beforeEach(() => {
    vi.resetAllMocks();
    draft = {
      _id: 'project-1', customerId, salesStaffId: actorId, title: 'Gate project',
      ocularAppointmentId: 'ocular-1', status: ProjectStatus.DRAFT, contractStatus: ContractStatus.UPLOADED,
      serviceType: 'gates', serviceTypes: ['gates'], initialDesignKeys: [], engineerIds: [], save: vi.fn(),
    };
    reports = [{ _id: 'report-1', serviceType: 'gates', visitType: 'ocular', status: 'submitted', save: vi.fn() }];
    mocks.projectFindById.mockResolvedValue(draft);
    mocks.projectFindOneAndUpdate.mockImplementation(async (_filter, update) => Object.assign(draft, update.$set));
    mocks.appointmentFindById.mockResolvedValue({ _id: 'ocular-1', status: AppointmentStatus.COMPLETED });
    mocks.reportFind.mockReturnValue({ sort: vi.fn().mockResolvedValue(reports) });
    mocks.projectItemFindOneAndUpdate.mockImplementation(async (_filter, update) => ({
      _id: 'item-1', ...update.$setOnInsert, ...update.$set, save: vi.fn(),
    }));
  });

  it('moves a For Ocular project to For Review after the ocular report is submitted', async () => {
    const project = await markOcularDone('project-1', actorId, [Role.SALES_STAFF]);
    expect(project).toMatchObject({ status: ProjectStatus.SUBMITTED, visitReportId: 'report-1' });
    // Design work is now part of costing; completing the ocular must not open a separate fee.
    expect(mocks.openDesignFee).not.toHaveBeenCalled();
    expect(mocks.projectFindOneAndUpdate).toHaveBeenCalledWith(
      { _id: 'project-1', status: ProjectStatus.DRAFT, ocularAppointmentId: 'ocular-1' },
      expect.anything(),
      expect.anything(),
    );
    expect(mocks.projectItemUpdateMany).toHaveBeenCalledWith(
      { projectId: 'project-1', status: ProjectStatus.DRAFT },
      { $set: { status: ProjectStatus.SUBMITTED } },
    );
  });

  it('requires the signed contract first', async () => {
    draft.contractStatus = ContractStatus.MISSING;
    await expect(markOcularDone('project-1', actorId, [Role.SALES_STAFF])).rejects.toThrow('Upload the signed contract first');
  });

  it('needs a scheduled ocular visit', async () => {
    draft.ocularAppointmentId = undefined;
    await expect(markOcularDone('project-1', actorId, [Role.SALES_STAFF])).rejects.toThrow('An ocular visit is needed');
  });

  it('needs the ocular visit to be finished', async () => {
    mocks.appointmentFindById.mockResolvedValue({ _id: 'ocular-1', status: AppointmentStatus.CONFIRMED });
    await expect(markOcularDone('project-1', actorId, [Role.SALES_STAFF])).rejects.toThrow('An ocular visit is needed');
    expect(mocks.projectFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it('needs at least one submitted ocular report', async () => {
    reports[0].status = 'draft';
    await expect(markOcularDone('project-1', actorId, [Role.SALES_STAFF])).rejects.toThrow('Submit all ocular reports');
  });

  it('ignores untouched draft reports once the ocular report is submitted', async () => {
    reports.push({ _id: 'report-2', serviceType: 'railings', visitType: 'ocular', status: 'draft', specifications: {}, photoKeys: [], save: vi.fn() });
    const project = await markOcularDone('project-1', actorId, [Role.SALES_STAFF]);
    expect(project).toMatchObject({ status: ProjectStatus.SUBMITTED, visitReportId: 'report-1' });
  });

  it('names a started draft report that still needs submitting', async () => {
    reports.push({ _id: 'report-2', serviceType: 'railings', visitType: 'ocular', status: 'draft', notes: 'Measured stairs', save: vi.fn() });
    await expect(markOcularDone('project-1', actorId, [Role.SALES_STAFF])).rejects.toThrow('Submit the remaining ocular report before marking the ocular visit as done: Railings');
  });

  it('sends a finished For Ocular project for review automatically', async () => {
    mocks.projectFindOne.mockResolvedValue(draft);
    const moved = await autoSendOcularProjectForReview('ocular-1');
    expect(moved).toMatchObject({ status: ProjectStatus.SUBMITTED });
  });

  it('waits while the ocular visit is not finished', async () => {
    mocks.projectFindOne.mockResolvedValue(draft);
    mocks.appointmentFindById.mockResolvedValue({ _id: 'ocular-1', status: AppointmentStatus.CONFIRMED });
    expect(await autoSendOcularProjectForReview('ocular-1')).toBeNull();
    expect(mocks.projectFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it('waits quietly while a started report is still a draft', async () => {
    mocks.projectFindOne.mockResolvedValue(draft);
    reports.push({ _id: 'report-2', serviceType: 'railings', visitType: 'consultation', status: 'draft', notes: 'Measured', save: vi.fn() });
    expect(await autoSendOcularProjectForReview('ocular-1')).toBeNull();
    expect(mocks.projectFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it('only lets the assigned sales staff mark it done', async () => {
    await expect(markOcularDone('project-1', 'someone-else', [Role.SALES_STAFF])).rejects.toThrow('Only the assigned sales staff');
  });
});

function appointment(overrides: Record<string, unknown> = {}) {
  return {
    _id: appointmentId,
    customerId,
    salesStaffId: actorId,
    status: AppointmentStatus.COMPLETED,
    siteAddress: 'Different appointment address',
    serviceTypes: ['gates'],
    customerSiteDetails: { customerRequirements: 'Old appointment requirements' },
    ...overrides,
  };
}

describe('createProject', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.appointmentFindById.mockResolvedValue(appointment());
    mocks.projectFindOne.mockResolvedValue(null);
    mocks.userFindOne.mockResolvedValue({ _id: customerId, roles: [Role.CUSTOMER], isActive: true });
    mocks.generateProjectNumber.mockResolvedValue('RMV-2026-0001');
    mocks.projectCreate.mockImplementation(async (payload) => ({ _id: 'project-1', ...payload, save: vi.fn() }));
    mocks.prepareOcularSchedule.mockResolvedValue(actorId);
    mocks.appointmentCreate.mockImplementation(async (payload) => ({ _id: 'ocular-appointment-1', ...payload }));
    mocks.reportFind.mockReturnValue({ sort: vi.fn().mockResolvedValue([]) });
    mocks.projectItemFindOneAndUpdate.mockImplementation(async (_filter, update) => ({
      _id: `item-${update.$set.serviceType}`,
      ...update.$setOnInsert,
      ...update.$set,
      save: vi.fn().mockResolvedValue(undefined),
    }));
    mocks.auditCreate.mockResolvedValue({});
    mocks.resolveOcularVisitData.mockResolvedValue(siteData);
    vi.mocked(verifyFileExists).mockResolvedValue(true);
  });

  it('saves the sales-pinned site and pending fee on the ocular appointment', async () => {
    mocks.reportFind.mockReturnValue({ sort: vi.fn().mockResolvedValue([]) });
    await createProject({
      customerId,
      quantity: 1,
      contractFileKey: input.contractFileKey,
      ocularVisit: { date: '2026-10-08', slotCode: '09:00', customerLocation: site, formattedAddress: 'Calamba, Laguna' },
    }, actorId, undefined, undefined, [Role.SALES_STAFF]);
    expect(mocks.resolveOcularVisitData).toHaveBeenCalledWith('ocular', 'Calamba, Laguna', site);
    expect(mocks.appointmentCreate).toHaveBeenCalledWith(expect.objectContaining({
      customerLocation: site,
      formattedAddress: 'Calamba, Laguna',
      ocularFee: 900,
      ocularFeeStatus: 'pending',
      bookingStatus: 'pending_payment',
    }));
  });

  it.each([undefined, appointmentId])('saves an ocular draft with its signed contract (appointment: %s)', async (sourceAppointmentId) => {
    mocks.reportFind.mockReturnValue({ sort: vi.fn().mockResolvedValue([{ _id: 'report-1', serviceType: 'gates', save: vi.fn() }]) });
    const project = await createProject({
      customerId,
      appointmentId: sourceAppointmentId,
      quantity: 1,
      contractFileKey: input.contractFileKey,
      ocularVisit: { date: '2026-10-08', slotCode: '09:00', customerLocation: site },
    }, actorId, undefined, undefined, [Role.SALES_STAFF]);
    expect(project).toMatchObject({ status: ProjectStatus.DRAFT, contractStatus: ContractStatus.UPLOADED, ocularAppointmentId: 'ocular-appointment-1' });
    expect(verifyFileExists).toHaveBeenCalledWith(input.contractFileKey);
    expect(mocks.appointmentCreate).toHaveBeenCalledOnce();
    expect(mocks.prepareOcularSchedule).toHaveBeenCalledWith(expect.objectContaining({ customerId, date: '2026-10-08', slotCode: '09:00' }));
    // prepareProjectOcularSchedule already validated the slot and staff, so it's created confirmed.
    expect(mocks.appointmentCreate).toHaveBeenCalledWith(expect.objectContaining({
      status: AppointmentStatus.CONFIRMED, confirmedBy: actorId, salesStaffId: actorId,
    }));
  });

  it('does not persist a draft or appointment when the ocular schedule is unavailable', async () => {
    mocks.prepareOcularSchedule.mockRejectedValue(new Error('Slot unavailable'));
    await expect(createProject({ ...input, ocularVisit: { date: '2026-10-08', slotCode: '09:00', customerLocation: site } }, actorId, undefined, undefined, [Role.SALES_STAFF])).rejects.toThrow('Slot unavailable');
    expect(mocks.projectCreate).not.toHaveBeenCalled();
    expect(mocks.appointmentCreate).not.toHaveBeenCalled();
  });

  it('creates a standalone draft using the project form and the acting sales staff', async () => {
    const project = await createProject(input, actorId, '127.0.0.1', 'vitest', [Role.SALES_STAFF]);

    expect(project).toMatchObject({
      ...input,
      projectNumber: 'RMV-2026-0001',
      salesStaffId: actorId,
      status: ProjectStatus.DRAFT,
      deliveryType: DeliveryType.SHOP_FABRICATED,
      contractStatus: ContractStatus.UPLOADED,
      contractFileKey: input.contractFileKey,
    });
    expect(project.appointmentId).toBeUndefined();
    expect(mocks.appointmentFindById).not.toHaveBeenCalled();
    expect(mocks.userFindOne).toHaveBeenCalledWith({ _id: customerId, roles: Role.CUSTOMER, isActive: true });
    expect(mocks.auditCreate).toHaveBeenCalledWith(expect.objectContaining({
      action: AuditAction.PROJECT_CREATED,
      actorId,
      targetId: 'project-1',
      ipAddress: '127.0.0.1',
      userAgent: 'vitest',
    }));
  });

  it.each([false, true])('creates a project without a typed site address with ocular selected: %s', async (withOcular) => {
    const { siteAddress: _siteAddress, ...withoutAddress } = input;
    const report = { _id: 'report-1', serviceType: 'gates', save: vi.fn() };
    mocks.reportFind.mockReturnValue({ sort: vi.fn().mockResolvedValue([report]) });
    const project = await createProject({
      ...withoutAddress,
      appointmentId,
      ocularVisit: withOcular ? { date: '2026-10-08', slotCode: '09:00', customerLocation: site } : undefined,
    }, actorId, undefined, undefined, [Role.SALES_STAFF]);
    expect(project.siteAddress).toBe(withOcular ? siteData.formattedAddress : undefined);
    expect(project.status).toBe(ProjectStatus.DRAFT);
  });

  it('rejects a project without a signed contract before creating anything', async () => {
    const { contractFileKey: _contractFileKey, ...withoutContract } = input;
    await expect(createProject(withoutContract as typeof input, actorId, undefined, undefined, [Role.SALES_STAFF]))
      .rejects.toThrow('Upload the signed contract to create the project');
    expect(mocks.projectCreate).not.toHaveBeenCalled();
    expect(mocks.appointmentCreate).not.toHaveBeenCalled();
    expect(mocks.prepareOcularSchedule).not.toHaveBeenCalled();
  });

  it('rejects a contract upload that cannot be verified', async () => {
    vi.mocked(verifyFileExists).mockResolvedValue(false);
    await expect(createProject(input, actorId, undefined, undefined, [Role.SALES_STAFF]))
      .rejects.toThrow('could not be verified');
    expect(mocks.projectCreate).not.toHaveBeenCalled();
  });

  it('keeps one project item per selected design, even for the same service', async () => {
    const designReports = [
      ['gates', 'gates-double-swing-gate', 'Double Swing Gate'],
      ['custom', 'custom-stainless-storage-cabinet', 'Stainless Storage Cabinet'],
      ['custom', 'custom-food-cart-kiosk-frame', 'Food Cart Kiosk Frame'],
      ['custom', 'custom-utility-frame', 'Utility Frame'],
    ].map(([serviceType, designId, designName], index) => ({
      _id: `report-${index}`,
      appointmentId,
      visitType: 'consultation',
      serviceType,
      selectedDesignTemplateId: designId,
      selectedDesignTemplateName: designName,
      photoKeys: [`visit-photos/${designId}.jpg`],
      save: vi.fn().mockResolvedValue(undefined),
    }));
    mocks.appointmentFindById.mockResolvedValue(appointment({ serviceTypes: ['gates', 'custom'] }));
    mocks.reportFind.mockReturnValue({ sort: vi.fn().mockResolvedValue(designReports) });
    mocks.projectItemFindOneAndUpdate.mockImplementation(async (filter, update) => ({
      _id: `item-${filter.selectedDesignTemplateId}`,
      ...update.$setOnInsert,
      ...update.$set,
      save: vi.fn().mockResolvedValue(undefined),
    }));

    await createProject({ ...input, appointmentId, serviceType: 'gates', visitReportId: undefined }, actorId, undefined, undefined, [Role.SALES_STAFF]);

    const itemCalls = mocks.projectItemFindOneAndUpdate.mock.calls;
    expect(itemCalls.map(([filter]) => filter)).toEqual([
      { projectId: 'project-1', serviceType: 'gates', selectedDesignTemplateId: 'gates-double-swing-gate' },
      { projectId: 'project-1', serviceType: 'custom', selectedDesignTemplateId: 'custom-stainless-storage-cabinet' },
      { projectId: 'project-1', serviceType: 'custom', selectedDesignTemplateId: 'custom-food-cart-kiosk-frame' },
      { projectId: 'project-1', serviceType: 'custom', selectedDesignTemplateId: 'custom-utility-frame' },
    ]);
    expect(itemCalls[2]![1]).toMatchObject({
      $set: { mediaKeys: ['visit-photos/custom-food-cart-kiosk-frame.jpg'] },
      $setOnInsert: { title: 'Food Cart Kiosk Frame' },
    });
    expect(designReports.every((report) => report.save.mock.calls.length > 0)).toBe(true);
  });

  it('rejects a consultation the customer declined', async () => {
    mocks.appointmentFindById.mockResolvedValue(appointment({ attendanceStatus: 'customer_declined' }));
    await expect(createProject({ ...input, appointmentId }, actorId, undefined, undefined, [Role.SALES_STAFF]))
      .rejects.toThrow('customer declined');
    expect(mocks.projectCreate).not.toHaveBeenCalled();
  });

  it('imports every appointment service as a separate project item with its own visit details', async () => {
    const canopyReport = {
      _id: 'report-canopy',
      appointmentId,
      visitType: 'ocular',
      serviceType: 'canopy',
      measurementUnit: 'mm',
      lineItems: [{ label: 'Main roof', length: 3200, width: 1800, quantity: 1 }],
      specifications: { measurements: { projectionLength: 1800, totalWidth: 3200 } },
      customerRequirements: 'Include a gutter',
      discussionNotes: 'Consultation note for canopy',
      notes: 'Ocular note for canopy',
      photoKeys: ['visit-photos/canopy.jpg'],
      videoKeys: [],
      sketchKeys: [],
      referenceImageKeys: [],
      save: vi.fn().mockResolvedValue(undefined),
    };
    const railingsReport = {
      _id: 'report-railings',
      appointmentId,
      visitType: 'ocular',
      serviceType: 'railings',
      measurementUnit: 'mm',
      lineItems: [{ label: 'Stair rail', length: 4100, height: 950, quantity: 2 }],
      specifications: { measurements: { totalRunLength: 4100, railHeight: 950 } },
      customerRequirements: 'Child-safe spacing',
      discussionNotes: 'Consultation note for railings',
      notes: 'Ocular note for railings',
      photoKeys: [],
      videoKeys: ['visit-videos/railings.mp4'],
      sketchKeys: [],
      referenceImageKeys: [],
      save: vi.fn().mockResolvedValue(undefined),
    };
    mocks.appointmentFindById.mockResolvedValue(appointment({ serviceTypes: ['canopy', 'railings'] }));
    mocks.reportFind.mockReturnValue({ sort: vi.fn().mockResolvedValue([canopyReport, railingsReport]) });

    const project = await createProject({ ...input, appointmentId }, actorId, undefined, undefined, [Role.SALES_STAFF]);

    expect(project).toMatchObject({
      ...input,
      appointmentId,
      salesStaffId: actorId,
      serviceTypes: ['canopy', 'railings'],
      visitReportId: 'report-canopy',
      lineItems: canopyReport.lineItems,
      specifications: canopyReport.specifications,
    });
    expect(mocks.reportFindOne).not.toHaveBeenCalled();
    expect(mocks.reportFind).toHaveBeenCalledWith({ appointmentId });
    expect(mocks.projectItemFindOneAndUpdate).toHaveBeenCalledTimes(2);
    expect(mocks.projectItemFindOneAndUpdate).toHaveBeenCalledWith(
      { projectId: 'project-1', serviceType: 'canopy', selectedDesignTemplateId: null },
      expect.objectContaining({
        $set: expect.objectContaining({
          serviceType: 'canopy',
          lineItems: canopyReport.lineItems,
          specifications: canopyReport.specifications,
          customerRequirements: 'Include a gutter',
          notes: 'Consultation note for canopy\n\nOcular note for canopy',
          mediaKeys: ['visit-photos/canopy.jpg'],
          ocularVisitReportId: 'report-canopy',
        }),
      }),
      { upsert: true, new: true },
    );
    expect(mocks.projectItemFindOneAndUpdate).toHaveBeenCalledWith(
      { projectId: 'project-1', serviceType: 'railings', selectedDesignTemplateId: null },
      expect.objectContaining({
        $set: expect.objectContaining({
          serviceType: 'railings',
          lineItems: railingsReport.lineItems,
          specifications: railingsReport.specifications,
          customerRequirements: 'Child-safe spacing',
          notes: 'Consultation note for railings\n\nOcular note for railings',
          mediaKeys: ['visit-videos/railings.mp4'],
          ocularVisitReportId: 'report-railings',
        }),
      }),
      { upsert: true, new: true },
    );
    expect(canopyReport).toMatchObject({ linkedProjectId: 'project-1', projectItemId: 'item-canopy' });
    expect(railingsReport).toMatchObject({ linkedProjectId: 'project-1', projectItemId: 'item-railings' });
    expect(canopyReport.save).toHaveBeenCalled();
    expect(railingsReport.save).toHaveBeenCalled();
    expect(mocks.projectItemCreate).not.toHaveBeenCalled();
  });

  it('creates the project first and schedules the ocular visit from project creation', async () => {
    const consultationReport = {
      _id: 'report-gates',
      appointmentId,
      visitType: 'consultation',
      status: 'submitted',
      submittedAt: new Date('2026-10-01T02:00:00Z') as Date | undefined,
      consultationSnapshot: undefined as Record<string, unknown> | undefined,
      serviceType: 'gates',
      measurementUnit: 'cm',
      lineItems: [],
      photoKeys: [],
      videoKeys: [],
      sketchKeys: [],
      referenceImageKeys: [],
      save: vi.fn().mockResolvedValue(undefined),
    };
    mocks.reportFind.mockReturnValue({ sort: vi.fn().mockResolvedValue([consultationReport]) });

    const project = await createProject({
      ...input,
      appointmentId,
      serviceType: 'gates',
      ocularVisit: { date: '2026-10-08', slotCode: '09:00', customerLocation: site },
    }, actorId, undefined, undefined, [Role.SALES_STAFF]);

    expect(project.status).toBe(ProjectStatus.DRAFT);
    expect(mocks.appointmentCreate).toHaveBeenCalledWith(expect.objectContaining({
      customerId,
      type: 'ocular',
      date: '2026-10-08',
      slotCode: '09:00',
      sourceConsultationAppointmentId: appointmentId,
      sourceConsultationReportId: 'report-gates',
    }));
    expect(consultationReport).toMatchObject({
      appointmentId: 'ocular-appointment-1',
      visitType: 'ocular',
      status: 'draft',
      linkedProjectId: 'project-1',
    });
    // The ocular draft has no submission yet; the consultation's time is kept in its snapshot.
    expect(consultationReport.submittedAt).toBeUndefined();
    expect(consultationReport.consultationSnapshot).toMatchObject({ submittedAt: new Date('2026-10-01T02:00:00Z') });
    expect(consultationReport.save).toHaveBeenCalled();
    expect(mocks.projectItemFindOneAndUpdate).toHaveBeenLastCalledWith(
      { projectId: 'project-1', serviceType: 'gates', selectedDesignTemplateId: null },
      expect.objectContaining({
        $set: expect.objectContaining({ ocularVisitReportId: 'report-gates' }),
      }),
      { upsert: true, new: true },
    );
  });

  it('creates a blank separate item instead of copying the primary item when a service has no report', async () => {
    const canopyReport = {
      _id: 'report-canopy',
      appointmentId,
      visitType: 'ocular',
      serviceType: 'canopy',
      measurementUnit: 'mm',
      lineItems: [{ label: 'Main roof', length: 3200, width: 1800, quantity: 1 }],
      specifications: { measurements: { projectionLength: 1800, totalWidth: 3200 } },
      photoKeys: [],
      videoKeys: [],
      sketchKeys: [],
      referenceImageKeys: [],
      save: vi.fn().mockResolvedValue(undefined),
    };
    mocks.appointmentFindById.mockResolvedValue(appointment({ serviceTypes: ['canopy', 'railings'] }));
    mocks.reportFind.mockReturnValue({ sort: vi.fn().mockResolvedValue([canopyReport]) });

    await createProject({ ...input, appointmentId, serviceType: 'canopy' }, actorId, undefined, undefined, [Role.SALES_STAFF]);

    expect(mocks.projectItemCreate).toHaveBeenCalledTimes(1);
    const fallbackItem = mocks.projectItemCreate.mock.calls[0]![0];
    expect(fallbackItem).toMatchObject({
      projectId: 'project-1',
      appointmentId,
      serviceType: 'railings',
      title: 'Railings',
      lineItems: [],
      initialDesignKeys: [],
      mediaKeys: [],
      designReviewStatus: 'not_required',
    });
    expect(fallbackItem).not.toHaveProperty('measurements');
    expect(fallbackItem).not.toHaveProperty('specifications');
    expect(fallbackItem).not.toHaveProperty('customerRequirements');
    expect(fallbackItem).not.toHaveProperty('notes');
  });

  it('gives a secondary item the customer-selected design for its service', async () => {
    mocks.appointmentFindById.mockResolvedValue(appointment({
      serviceTypes: ['railings', 'custom'],
      selectedDesignTemplates: [
        { id: 'rail-1', name: 'Commercial Stainless Guardrail', imageUrl: '/rail.jpg', serviceId: 'railings', serviceLabel: 'Railings', serviceType: 'railings' },
        { id: 'cart-1', name: 'Food Cart Kiosk Frame', imageUrl: '/cart.jpg', serviceId: 'custom', serviceLabel: 'Custom', serviceType: 'custom' },
      ],
    }));
    mocks.reportFind.mockReturnValue({ sort: vi.fn().mockResolvedValue([]) });

    await createProject({ ...input, appointmentId, serviceType: 'railings' }, actorId, undefined, undefined, [Role.SALES_STAFF]);

    expect(mocks.projectItemCreate).toHaveBeenCalledTimes(2);
    const custom = mocks.projectItemCreate.mock.calls.map((call) => call[0]).find((item) => item.serviceType === 'custom');
    expect(custom).toMatchObject({ selectedDesignTemplateId: 'cart-1', selectedDesignTemplateName: 'Food Cart Kiosk Frame' });
  });

  it('creates items only for the services the sales staff kept', async () => {
    mocks.appointmentFindById.mockResolvedValue(appointment({ serviceTypes: ['railings', 'custom'] }));
    mocks.reportFind.mockReturnValue({ sort: vi.fn().mockResolvedValue([]) });

    await createProject({ ...input, appointmentId, serviceType: 'railings', serviceTypes: ['railings'] }, actorId, undefined, undefined, [Role.SALES_STAFF]);

    expect(mocks.projectItemCreate).toHaveBeenCalledTimes(1);
    expect(mocks.projectItemCreate.mock.calls[0]![0]).toMatchObject({ serviceType: 'railings' });
  });

  it('creates every chosen item for a walk-in project with no appointment', async () => {
    await createProject({ ...input, serviceType: 'gates', serviceTypes: ['gates', 'railings'] }, actorId, undefined, undefined, [Role.SALES_STAFF]);

    expect(mocks.projectItemCreate.mock.calls.map((call) => call[0].serviceType)).toEqual(['gates', 'railings']);
  });

  it('saves the details sales entered for each additional item', async () => {
    mocks.appointmentFindById.mockResolvedValue(appointment({ serviceTypes: ['railings', 'custom'] }));
    mocks.reportFind.mockReturnValue({ sort: vi.fn().mockResolvedValue([]) });

    await createProject({
      ...input,
      appointmentId,
      serviceType: 'railings',
      additionalItems: [{
        serviceType: 'custom',
        selectedDesignTemplateId: 'cart-1',
        materials: 'SS 304',
        initialDesignKeys: ['projects/initial-design/cart.jpg'],
        photoKeys: ['projects/photos/cart.jpg'],
      }],
    }, actorId, undefined, undefined, [Role.SALES_STAFF]);

    expect(mocks.projectItemCreate.mock.calls.map((call) => call[0].serviceType)).toEqual(['railings', 'custom']);
    expect(mocks.projectItemFindOneAndUpdate).toHaveBeenCalledWith(
      { projectId: 'project-1', serviceType: 'custom' },
      { $set: expect.objectContaining({
        selectedDesignTemplateId: 'cart-1',
        materials: 'SS 304',
        mediaKeys: ['projects/photos/cart.jpg'],
        designReviewStatus: 'pending',
      }) },
      { new: true },
    );
  });

  it('attaches a form-uploaded initial design only to the matching primary item', async () => {
    const canopyReport = {
      _id: 'report-canopy',
      appointmentId,
      visitType: 'ocular',
      serviceType: 'canopy',
      photoKeys: [],
      videoKeys: [],
      sketchKeys: [],
      referenceImageKeys: [],
      save: vi.fn().mockResolvedValue(undefined),
    };
    const railingsReport = {
      _id: 'report-railings',
      appointmentId,
      visitType: 'ocular',
      serviceType: 'railings',
      photoKeys: [],
      videoKeys: [],
      sketchKeys: [],
      referenceImageKeys: [],
      save: vi.fn().mockResolvedValue(undefined),
    };
    mocks.appointmentFindById.mockResolvedValue(appointment({ serviceTypes: ['canopy', 'railings'] }));
    mocks.reportFind.mockReturnValue({ sort: vi.fn().mockResolvedValue([canopyReport, railingsReport]) });

    await createProject({
      ...input,
      appointmentId,
      serviceType: 'canopy',
      initialDesignKeys: ['projects/initial-design/canopy.pdf'],
      initialDesignNotes: 'Canopy concept',
    }, actorId, undefined, undefined, [Role.SALES_STAFF]);

    const canopyUpdate = mocks.projectItemFindOneAndUpdate.mock.calls.find(
      ([filter]) => filter.serviceType === 'canopy',
    )?.[1];
    const railingsUpdate = mocks.projectItemFindOneAndUpdate.mock.calls.find(
      ([filter]) => filter.serviceType === 'railings',
    )?.[1];
    expect(canopyUpdate?.$setOnInsert).toMatchObject({
      initialDesignKeys: ['projects/initial-design/canopy.pdf'],
      initialDesignNotes: 'Canopy concept',
      designReviewStatus: 'pending',
    });
    expect(railingsUpdate?.$setOnInsert).toMatchObject({
      initialDesignKeys: [],
      designReviewStatus: 'not_required',
    });
  });

  it('repairs an older primary item that is missing its project-level initial design', async () => {
    const existingItem = {
      _id: 'item-canopy',
      initialDesignKeys: [],
      initialDesignNotes: undefined,
      designReviewStatus: 'not_required',
      save: vi.fn().mockResolvedValue(undefined),
    };
    const canopyReport = {
      _id: 'report-canopy',
      appointmentId,
      visitType: 'ocular',
      serviceType: 'canopy',
      photoKeys: [],
      videoKeys: [],
      sketchKeys: [],
      referenceImageKeys: [],
      save: vi.fn().mockResolvedValue(undefined),
    };
    mocks.appointmentFindById.mockResolvedValue(appointment({ serviceTypes: ['canopy'] }));
    mocks.reportFind.mockReturnValue({ sort: vi.fn().mockResolvedValue([canopyReport]) });
    mocks.projectItemFindOneAndUpdate.mockResolvedValue(existingItem);

    await createProject({
      ...input,
      appointmentId,
      serviceType: 'canopy',
      initialDesignKeys: ['projects/initial-design/canopy.pdf'],
      initialDesignNotes: 'Canopy concept',
    }, actorId, undefined, undefined, [Role.SALES_STAFF]);

    expect(existingItem).toMatchObject({
      initialDesignKeys: ['projects/initial-design/canopy.pdf'],
      initialDesignNotes: 'Canopy concept',
      designReviewStatus: 'pending',
    });
    expect(existingItem.save).toHaveBeenCalled();
  });

  it('saves moved specifications, design and attachment data on an independent project', async () => {
    const movedFields = {
      preferredDesign: 'Minimalist', customerRequirements: 'Child safe edges',
      specifications: { materialsDesign: { material: 'Stainless 304' } },
      lineItems: [{ label: 'Left panel', width: 40, quantity: 2 }],
      initialDesignKeys: ['projects/initial-design/sketch.pdf'], initialDesignNotes: 'Rounded corners',
      selectedDesignTemplateId: 'template-1', selectedDesignTemplateName: 'Steel gate',
      photoKeys: ['visit-photos/site.jpg'], videoKeys: ['visit-videos/site.mp4'],
      sketchKeys: ['visit-sketches/sketch.pdf'], referenceImageKeys: ['visit-references/reference.jpg'],
    };
    const project = await createProject({ ...input, ...movedFields }, actorId);
    expect(project).toMatchObject({ ...movedFields, designReviewStatus: 'pending' });
    expect(project.mediaKeys).toEqual([
      'visit-photos/site.jpg', 'visit-videos/site.mp4', 'visit-sketches/sketch.pdf', 'visit-references/reference.jpg',
    ]);
    expect(mocks.appointmentFindById).not.toHaveBeenCalled();
    expect(mocks.reportFindOne).not.toHaveBeenCalled();
  });

  it('supports the legacy linked input by resolving the customer from the appointment', async () => {
    const { customerId: _customerId, ...legacyInput } = input;
    const project = await createProject({ ...legacyInput, appointmentId }, actorId);
    expect(project.customerId).toBe(customerId);
  });

  it('allows an admin to link another sales staff appointment while retaining the assigned staff', async () => {
    const project = await createProject({ ...input, appointmentId }, 'admin-1', undefined, undefined, [Role.ADMIN]);
    expect(project.salesStaffId).toBe(actorId);
  });

  it.each([undefined, 'other-sales-staff'])('rejects appointments not assigned to the actor (%s)', async (salesStaffId) => {
    mocks.appointmentFindById.mockResolvedValue(appointment({ salesStaffId }));
    await expect(createProject({ ...input, appointmentId }, actorId, undefined, undefined, [Role.SALES_STAFF]))
      .rejects.toMatchObject({ statusCode: 403 });
    expect(mocks.projectCreate).not.toHaveBeenCalled();
  });

  it.each(Object.values(AppointmentStatus).filter((status) => status !== AppointmentStatus.COMPLETED))(
    'rejects linking an appointment in %s status', async (status) => {
      mocks.appointmentFindById.mockResolvedValue(appointment({ status }));
      await expect(createProject({ ...input, appointmentId }, actorId))
        .rejects.toThrow('Only completed appointments can be linked');
      expect(mocks.projectCreate).not.toHaveBeenCalled();
    },
  );

  it('rejects a link to another customer appointment', async () => {
    mocks.appointmentFindById.mockResolvedValue(appointment({ customerId: 'other-customer' }));
    await expect(createProject({ ...input, appointmentId }, actorId))
      .rejects.toThrow('The appointment must belong to the selected customer');
    expect(mocks.projectCreate).not.toHaveBeenCalled();
  });

  it('rejects a missing appointment', async () => {
    mocks.appointmentFindById.mockResolvedValue(null);
    await expect(createProject({ ...input, appointmentId }, actorId)).rejects.toMatchObject({ statusCode: 404 });
    expect(mocks.projectCreate).not.toHaveBeenCalled();
  });

  it('rejects a duplicate appointment link', async () => {
    mocks.projectFindOne.mockResolvedValue({ _id: 'existing-project' });
    await expect(createProject({ ...input, appointmentId }, actorId))
      .rejects.toMatchObject({ statusCode: 409, code: 'DUPLICATE_ENTRY' });
    expect(mocks.projectCreate).not.toHaveBeenCalled();
  });

  it('rejects a customer who is missing, inactive, or is not a customer', async () => {
    mocks.userFindOne.mockResolvedValue(null);
    await expect(createProject(input, actorId)).rejects.toThrow('Select an active customer');
    expect(mocks.userFindOne).toHaveBeenCalledWith({ _id: customerId, roles: Role.CUSTOMER, isActive: true });
    expect(mocks.projectCreate).not.toHaveBeenCalled();
  });

  it('rejects an input without either a customer or an appointment', async () => {
    const { customerId: _customerId, ...missingCustomerInput } = input;
    await expect(createProject(missingCustomerInput, actorId)).rejects.toThrow('Select a customer');
    expect(mocks.projectCreate).not.toHaveBeenCalled();
  });

  it('rejects creation when the uploaded contract cannot be verified', async () => {
    vi.mocked(verifyFileExists).mockResolvedValue(false);
    await expect(createProject(input, actorId)).rejects.toThrow('Uploaded contract file could not be verified');
    expect(mocks.projectCreate).not.toHaveBeenCalled();
  });
});

describe('assignFabricationStaff', () => {
  const leadId = 'eeeeeeeeeeeeeeeeeeeeeeee';
  const assistantIds = ['ffffffffffffffffffffffff', 'dddddddddddddddddddddddd'];

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.projectItemFind.mockReturnValue({ select: vi.fn().mockResolvedValue([]) });
    mocks.paymentPlanFindOne.mockResolvedValue(null);
    mocks.blueprintFindOne.mockReturnValue({
      sort: vi.fn().mockReturnValue({
        select: vi.fn().mockResolvedValue({ status: 'approved' }),
      }),
    });
    mocks.userFindOne.mockResolvedValue({ _id: 'fabricator-1' });
    mocks.auditCreate.mockResolvedValue({});
  });

  it('assigns the fabrication team before payment while keeping updates locked', async () => {
    const project = {
      _id: { toString: () => 'project-1' },
      customerId: { toString: () => 'customer-1' },
      title: 'Kitchen Counter',
      status: ProjectStatus.PAYMENT_PENDING,
      fabricationAssistantIds: [],
    };
    const saved = { ...project, fabricationLeadId: leadId, fabricationAssistantIds: assistantIds, fabricationAutoAssignedAt: null };
    mocks.projectFindById.mockResolvedValue(project);
    mocks.projectFindOneAndUpdate.mockResolvedValue(saved);
    mocks.userFindOne.mockResolvedValue({ _id: leadId });
    mocks.userFind.mockResolvedValue(assistantIds.map((_id) => ({ _id })));

    const result = await assignFabricationStaff(
      'project-1',
      { fabricationLeadId: leadId, fabricationAssistantIds: assistantIds },
      actorId,
    );

    expect(result).toBe(saved);
    expect(result).toMatchObject({ status: ProjectStatus.PAYMENT_PENDING, fabricationLeadId: leadId, fabricationAssistantIds: assistantIds });
    // Saved only if nobody set a team meanwhile and it did not start meanwhile; a person chose it,
    // so it is not the system's pick.
    const [filter, update] = mocks.projectFindOneAndUpdate.mock.calls[0]!;
    expect(filter).toEqual({
      _id: project._id,
      status: ProjectStatus.PAYMENT_PENDING,
      fabricationLeadId: null,
      $or: [{ fabricationAssistantIds: { $size: 0 } }, { fabricationAssistantIds: { $exists: false } }],
    });
    expect(update.$set).toEqual({ fabricationLeadId: leadId, fabricationAssistantIds: assistantIds, fabricationAutoAssignedAt: null });
    expect(mocks.auditCreate.mock.calls[0]![0]).toMatchObject({ actorId, details: { fabricationLeadId: leadId } });
    expect(mocks.auditCreate.mock.calls[0]![0].details).not.toHaveProperty('automatic');
    expect(mocks.projectItemUpdateMany).not.toHaveBeenCalled();
    const busyMessage = 'Another team assignment for this fabricator is being saved right now. Please try again in a moment.';
    expect(scheduling.acquireStaffLock.mock.calls).toEqual([assistantIds[1], leadId, assistantIds[0]].map((staffId) => [
      { held: [] }, { staffId, date: 'all-dates', slot: 'fabricator-team' }, actorId, busyMessage,
    ]));
    expect(scheduling.acquireStaffLock.mock.invocationCallOrder[2]).toBeLessThan(scheduling.assertFabricatorsFree.mock.invocationCallOrder[0]);
    // Not started yet: the lead may be busy (a reservation, QA 2026-11-30); the assistants must be free.
    expect(scheduling.assertFabricatorsFree).toHaveBeenCalledWith('project-1', assistantIds);
  });

  it('does not save a team whose assistant is on another project in the workshop', async () => {
    mocks.projectFindById.mockResolvedValue({ _id: 'project-1', status: ProjectStatus.PAYMENT_PENDING, fabricationAssistantIds: [] });
    mocks.userFindOne.mockResolvedValue({ _id: 'fabricator-1' });
    mocks.userFind.mockResolvedValue([{ _id: 'fabricator-2' }]);
    scheduling.assertFabricatorsFree.mockRejectedValueOnce(new Error('Lance Zelot is already on PRJ-2026-00051 (Lead)'));

    await expect(assignFabricationStaff('project-1', { fabricationLeadId: 'fabricator-1', fabricationAssistantIds: ['fabricator-2'] }, actorId))
      .rejects.toThrow('already on PRJ-2026-00051');
    expect(scheduling.assertFabricatorsFree).toHaveBeenCalledWith('project-1', ['fabricator-2']);
    expect(mocks.projectFindOneAndUpdate).not.toHaveBeenCalled();
  });

  // QA 2026-11-28: no overlap, no double assign.
  it('checks only the people joining when the team of a project already in the workshop changes', async () => {
    const newcomer = 'cccccccccccccccccccccccc';
    const project = {
      _id: 'project-1', customerId: 'customer-1', title: 'Railings', status: ProjectStatus.FABRICATION,
      fabricationLeadId: leadId, fabricationAssistantIds: [assistantIds[0]],
    };
    mocks.projectFindById.mockResolvedValue(project);
    mocks.projectFindOneAndUpdate.mockResolvedValue({ ...project, fabricationAssistantIds: [assistantIds[0], newcomer] });
    mocks.userFind.mockResolvedValue([{ _id: assistantIds[0] }, { _id: newcomer }]);

    await assignFabricationStaff('project-1', {
      fabricationLeadId: leadId, fabricationAssistantIds: [assistantIds[0], newcomer], expectedLeadId: leadId, expectedAssistantIds: [assistantIds[0]],
    }, actorId);

    // The lead and the kept assistant are already on this project; they may also have the next one.
    expect(scheduling.assertFabricatorsFree).toHaveBeenCalledWith('project-1', [newcomer]);
    expect(scheduling.acquireStaffLock).toHaveBeenCalledTimes(1);
    expect(mocks.projectFindOneAndUpdate.mock.calls[0]![0]).toEqual({
      _id: 'project-1', status: ProjectStatus.FABRICATION, fabricationLeadId: leadId, fabricationAssistantIds: [assistantIds[0]],
    });
  });

  // Notifications per role 2026-11-28: a person's Save Team tells everyone whose place changed.
  describe('Save Team notices', () => {
    const kept = assistantIds[0]!;
    const joining = '999999999999999999999999';
    const names: Record<string, { firstName: string; lastName: string }> = {
      [actorId]: { firstName: 'Elon', lastName: 'Must' },
      [leadId]: { firstName: 'Lance', lastName: 'Zelot' },
      [kept]: { firstName: 'Ana', lastName: 'Cruz' },
      [joining]: { firstName: 'Ben', lastName: 'Reyes' },
    };
    const noticesTitled = (title: string) => vi.mocked(notifyUsers).mock.calls.filter((call) => call[2] === title);
    const inWorkshop = (assistants: string[]) => ({
      _id: 'project-1', customerId: 'customer-1', title: 'Railings', status: ProjectStatus.FABRICATION,
      fabricationLeadId: leadId, fabricationAssistantIds: assistants,
    });

    beforeEach(() => {
      mocks.userFindOne.mockImplementation(async (filter: { _id: string }) => ({ _id: filter._id, ...names[filter._id] }));
    });

    it('same lead: the new assistant, the removed one and the lead (Team Updated) hear it, after which the auto-assign runs', async () => {
      const project = inWorkshop([kept]);
      mocks.projectFindById.mockResolvedValue(project);
      mocks.projectFindOneAndUpdate.mockResolvedValue({ ...project, fabricationAssistantIds: [joining] });
      mocks.userFind.mockResolvedValue([{ _id: joining }]);

      await assignFabricationStaff('project-1', {
        fabricationLeadId: leadId, fabricationAssistantIds: [joining], expectedLeadId: leadId, expectedAssistantIds: [kept],
      }, actorId);

      const excludeActor = { excludeUserId: actorId };
      expect(noticesTitled('Fabrication Assignment')).toEqual([[
        [joining], 'fabrication', 'Fabrication Assignment',
        expect.stringMatching(/^Elon Must added you as an assistant for project "Railings" \(lead: Lance Zelot\)\./),
        '/projects/project-1', excludeActor,
      ]]);
      expect(noticesTitled('Fabrication Assignment Changed')).toEqual([[
        [kept], 'fabrication', 'Fabrication Assignment Changed',
        'Elon Must removed you from the fabrication team of project "Railings".', '/projects/project-1', excludeActor,
      ]]);
      expect(noticesTitled('Fabrication Team Updated')).toEqual([[
        [leadId], 'fabrication', 'Fabrication Team Updated',
        'Elon Must updated the assistants of "Railings" (1 assistant).', '/projects/project-1', excludeActor,
      ]]);
      // The lead who stays is not told "You have been assigned as lead" again.
      expect(createAndSendNotification).not.toHaveBeenCalledWith(leadId, expect.anything(), 'Fabrication Assignment', expect.anything(), expect.anything());
      // Realtime: Kept may take a waiting project now; run after the locks.
      expect(autoAssignTrigger).toHaveBeenCalledExactlyOnceWith('team_saved');
      expect(autoAssignTrigger.mock.invocationCallOrder[0]).toBeGreaterThan(mocks.projectFindOneAndUpdate.mock.invocationCallOrder[0]!);
    });

    it('new lead: the new lead is assigned, the old lead is told he was removed, nobody gets Team Updated', async () => {
      const project = inWorkshop([]);
      mocks.projectFindById.mockResolvedValue(project);
      mocks.projectFindOneAndUpdate.mockResolvedValue({ ...project, fabricationLeadId: joining });
      mocks.userFind.mockResolvedValue([]);

      await assignFabricationStaff('project-1', {
        fabricationLeadId: joining, fabricationAssistantIds: [], expectedLeadId: leadId, expectedAssistantIds: [],
      }, actorId);

      expect(createAndSendNotification).toHaveBeenCalledWith(
        joining, 'fabrication', 'Fabrication Assignment', expect.stringContaining('You have been assigned as lead for project "Railings".'), '/projects/project-1',
      );
      expect(noticesTitled('Fabrication Assignment Changed').map((call) => call[0])).toEqual([[leadId]]);
      expect(noticesTitled('Fabrication Team Updated')).toEqual([]);
    });
  });

  it('assigns nothing twice: the same team again is a no-op, a stale form or a team changed meanwhile is a 409', async () => {
    const project = { _id: 'project-1', status: ProjectStatus.FABRICATION, fabricationLeadId: leadId, fabricationAssistantIds: [], fabricationAutoAssignedAt: new Date() };
    mocks.projectFindById.mockResolvedValue(project);

    // Unchanged / repeated save.
    await expect(assignFabricationStaff('project-1', { fabricationLeadId: leadId, fabricationAssistantIds: [], expectedLeadId: null }, actorId))
      .resolves.toBe(project);
    // A form opened before the system assigned the lead.
    await expect(assignFabricationStaff('project-1', { fabricationLeadId: assistantIds[0], fabricationAssistantIds: [], expectedLeadId: null }, actorId))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('just assigned automatically') });
    // Changed between the read and the save (e.g. the auto-assign ran at the same moment).
    mocks.userFind.mockResolvedValue([]);
    mocks.projectFindOneAndUpdate.mockResolvedValue(null);
    await expect(assignFabricationStaff('project-1', { fabricationLeadId: assistantIds[0], fabricationAssistantIds: [], expectedLeadId: leadId }, actorId))
      .rejects.toMatchObject({ statusCode: 409 });
    // The lead can't also be an assistant.
    await expect(assignFabricationStaff('project-1', { fabricationLeadId: leadId, fabricationAssistantIds: [leadId] }, actorId))
      .rejects.toThrow('cannot also be an assistant');

    expect(mocks.auditCreate).not.toHaveBeenCalled();
    expect(createAndSendNotification).not.toHaveBeenCalled();
  });
});

// Panel note 2026-11-27: the system gives a paid project waiting for a team its lead.
describe('autoAssignFabricationLead (system assignment)', () => {
  const leadId = 'eeeeeeeeeeeeeeeeeeeeeeee';
  const waitingRow = { _id: 'project-1', status: ProjectStatus.PAYMENT_PENDING };
  const savedProject = () => ({
    _id: { toString: () => 'project-1' },
    projectNumber: 'PRJ-2026-00090',
    title: 'Railings',
    customerId: { toString: () => 'customer-1' },
    engineerIds: ['engineer-1'],
    status: ProjectStatus.PAYMENT_PENDING,
    fabricationAssistantIds: [],
  });

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.projectItemFind.mockReturnValue({ select: vi.fn().mockResolvedValue([]) });
    mocks.paymentPlanFindOne.mockResolvedValue(null);
    mocks.blueprintFindOne.mockReturnValue({ sort: vi.fn().mockReturnValue({ select: vi.fn().mockResolvedValue({ status: 'approved' }) }) });
    mocks.auditCreate.mockResolvedValue({});
    mocks.projectFindOne.mockReturnValue({ select: vi.fn().mockResolvedValue(waitingRow) });
    mocks.userFindOne.mockReturnValue({ select: vi.fn().mockResolvedValue({ _id: leadId, firstName: 'Lance', lastName: 'Zelot' }) });
    mocks.projectFind.mockReturnValue(rowsQuery([])); // no paid reservation waits for the lead
  });

  it('never gives the line a fabricator whose paid reservation waits for them ("isusunod siya")', async () => {
    mocks.projectFind.mockReturnValue(rowsQuery([{ _id: 'reserved-1', projectNumber: 'PRJ-2026-00091', fabricationLeadId: leadId }]));
    mocks.paymentPlanFind.mockReturnValue(rowsQuery([{ projectId: 'reserved-1', stages: [{ status: 'verified' }] }]));
    mocks.projectItemFind.mockReturnValue(rowsQuery([]));

    await expect(autoAssignFabricationLead('project-1', leadId, { kind: 'free' })).resolves.toBeNull();
    expect(mocks.projectFind.mock.calls[0]![0]).toEqual({ status: ProjectStatus.PAYMENT_PENDING, fabricationLeadId: { $in: [leadId] } });
    expect(mocks.projectFindOneAndUpdate).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('fills an empty lead atomically, records it as System and tells the lead, engineers and customer', async () => {
    const project = savedProject();
    mocks.projectFindOneAndUpdate.mockResolvedValue(project);
    mocks.projectFindById.mockResolvedValue(project);

    const result = await autoAssignFabricationLead('project-1', leadId, {
      kind: 'nearest_completion',
      fromProject: { _id: 'p-51', projectNumber: 'PRJ-2026-00051', stage: 'quality_check' },
    });

    expect(result).toBe(project);
    const [filter, update] = mocks.projectFindOneAndUpdate.mock.calls[0]!;
    expect(filter).toEqual({ _id: 'project-1', status: ProjectStatus.PAYMENT_PENDING, fabricationLeadId: null });
    expect(update.$set).toMatchObject({ fabricationLeadId: leadId, fabricationAssistantIds: [], fabricationAutoAssignedAt: expect.any(Date) });
    expect(scheduling.acquireStaffLock).toHaveBeenCalledWith(
      { held: [] }, { staffId: leadId, date: 'all-dates', slot: 'fabricator-team' }, leadId, expect.any(String),
    );
    expect(scheduling.assertFabricatorsFree).toHaveBeenCalledWith('project-1', [leadId]);
    // On leave / unavailable fabricators are never picked.
    expect(mocks.userFindOne.mock.calls[0]![0]).toMatchObject({
      _id: leadId, availabilityStatus: { $nin: [StaffAvailabilityStatus.ON_LEAVE, StaffAvailabilityStatus.UNAVAILABLE] },
    });

    const audit = mocks.auditCreate.mock.calls[0]![0];
    expect(audit).not.toHaveProperty('actorId');
    expect(audit.details).toMatchObject({ automatic: true, reason: 'nearest_completion', fromProjectNumber: 'PRJ-2026-00051', fabricationLeadId: leadId });

    const leadNotice = vi.mocked(createAndSendNotification).mock.calls.find(([userId]) => userId === leadId)!;
    expect(leadNotice[2]).toBe('Auto-assigned as Lead');
    expect(leadNotice[3]).toContain('because PRJ-2026-00051 reached Quality Check');
    expect(leadNotice[3]).toContain('Add your assistants in the project.');
    const engineerNotice = vi.mocked(notifyUsers).mock.calls[0]!;
    expect(engineerNotice[0]).toEqual(['engineer-1']);
    expect(engineerNotice[3]).toBe('Lance Zelot was assigned automatically as lead for PRJ-2026-00090 "Railings" (PRJ-2026-00051 reached Quality Check). You can change the team in the project.');
    expect(vi.mocked(createAndSendNotification).mock.calls.some(([userId]) => userId === 'customer-1')).toBe(true);
  });

  it('leaves a project that got its lead meanwhile, or a fabricator no longer free, untouched', async () => {
    mocks.projectFindOne.mockReturnValue({ select: vi.fn().mockResolvedValue(null) });
    await expect(autoAssignFabricationLead('project-1', leadId, { kind: 'free' })).resolves.toBeNull();

    mocks.projectFindOne.mockReturnValue({ select: vi.fn().mockResolvedValue(waitingRow) });
    scheduling.assertFabricatorsFree.mockRejectedValueOnce(new Error('still on PRJ-2026-00051'));
    await expect(autoAssignFabricationLead('project-1', leadId, { kind: 'free' })).resolves.toBeNull();

    mocks.userFindOne.mockReturnValue({ select: vi.fn().mockResolvedValue(null) }); // on leave by now
    await expect(autoAssignFabricationLead('project-1', leadId, { kind: 'free' })).resolves.toBeNull();

    mocks.userFindOne.mockReturnValue({ select: vi.fn().mockResolvedValue({ _id: leadId, firstName: 'Lance', lastName: 'Zelot' }) });
    mocks.projectFindOneAndUpdate.mockResolvedValue(null); // an engineer saved a team first
    await expect(autoAssignFabricationLead('project-1', leadId, { kind: 'free' })).resolves.toBeNull();

    expect(mocks.auditCreate).not.toHaveBeenCalled();
    expect(createAndSendNotification).not.toHaveBeenCalled();
  });
});

describe('updateFabricationAssistants (the lead picks assistants)', () => {
  const leadId = 'eeeeeeeeeeeeeeeeeeeeeeee';
  const ana = 'ffffffffffffffffffffffff';
  const ben = 'dddddddddddddddddddddddd';
  let project: Record<string, any>;

  beforeEach(() => {
    vi.resetAllMocks();
    project = {
      _id: 'project-1',
      title: 'Railings',
      status: ProjectStatus.FABRICATION,
      fabricationLeadId: { toString: () => leadId },
      fabricationAssistantIds: [ben],
      engineerIds: ['engineer-1'],
    };
    mocks.projectFindById.mockResolvedValue(project);
    mocks.projectFindOneAndUpdate.mockImplementation(async (_filter, update) => ({ ...project, ...update.$set }));
    mocks.userFind.mockReturnValue({ select: vi.fn().mockResolvedValue([{ _id: ana }]) });
    mocks.userFindOne.mockReturnValue({ select: vi.fn().mockResolvedValue({ firstName: 'Lance', lastName: 'Zelot' }) });
    mocks.auditCreate.mockResolvedValue({});
  });

  it('lets the lead add and remove assistants, checking only the people joining', async () => {
    await updateFabricationAssistants('project-1', { fabricationAssistantIds: [ana] }, leadId);

    expect(project.fabricationAssistantIds).toEqual([ana]);
    // Saved only if the lead and the assistants are still the ones read (no lost update).
    expect(mocks.projectFindOneAndUpdate).toHaveBeenCalledOnce();
    expect(mocks.projectFindOneAndUpdate.mock.calls[0]![0]).toEqual({
      _id: 'project-1', fabricationLeadId: project.fabricationLeadId, fabricationAssistantIds: [ben],
    });
    expect(scheduling.acquireStaffLock).toHaveBeenCalledTimes(1);
    expect(scheduling.assertFabricatorsFree).toHaveBeenCalledWith('project-1', [ana]);
    expect(mocks.auditCreate.mock.calls[0]![0]).toMatchObject({ actorId: leadId, details: { change: 'assistants', added: [ana], removed: [ben] } });
    const notices = vi.mocked(createAndSendNotification).mock.calls.map(([userId, , title, message]) => [userId, title, message]);
    expect(notices).toEqual([
      [ana, 'Fabrication Assignment', 'Lance Zelot added you as an assistant for project "Railings".'],
      [ben, 'Fabrication Assignment Changed', 'Lance Zelot removed you from the assistants of project "Railings".'],
    ]);
    expect(vi.mocked(notifyUsers).mock.calls[0]![0]).toEqual(['engineer-1']);
    expect(vi.mocked(notifyUsers).mock.calls[0]![5]).toEqual({ excludeUserId: leadId });
  });

  it('allows only the lead of this project, while it is waiting for payment or in fabrication', async () => {
    await expect(updateFabricationAssistants('project-1', { fabricationAssistantIds: [ana] }, 'cccccccccccccccccccccccc'))
      .rejects.toMatchObject({ statusCode: 403 });
    project.status = ProjectStatus.COMPLETED;
    await expect(updateFabricationAssistants('project-1', { fabricationAssistantIds: [ana] }, leadId))
      .rejects.toThrow('waiting for payment or in fabrication');
    expect(mocks.projectFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it("refuses a stale assistants list or a team changed at the same time with 409, saving nothing", async () => {
    await expect(updateFabricationAssistants('project-1', { fabricationAssistantIds: [ana], expectedAssistantIds: [] }, leadId))
      .rejects.toMatchObject({ statusCode: 409 });
    mocks.projectFindOneAndUpdate.mockResolvedValue(null);
    await expect(updateFabricationAssistants('project-1', { fabricationAssistantIds: [ana], expectedAssistantIds: [ben] }, leadId))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(project.fabricationAssistantIds).toEqual([ben]);
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('rejects the lead as an assistant, unknown staff, and anyone still on another workshop project', async () => {
    await expect(updateFabricationAssistants('project-1', { fabricationAssistantIds: [leadId] }, leadId))
      .rejects.toThrow('cannot also be an assistant');
    mocks.userFind.mockReturnValue({ select: vi.fn().mockResolvedValue([]) });
    await expect(updateFabricationAssistants('project-1', { fabricationAssistantIds: [ana] }, leadId))
      .rejects.toThrow('invalid');
    mocks.userFind.mockReturnValue({ select: vi.fn().mockResolvedValue([{ _id: ben }, { _id: ana }]) });
    scheduling.assertFabricatorsFree.mockRejectedValueOnce(new Error('Ana Reyes is still on PRJ-2026-00051 (Lead)'));
    await expect(updateFabricationAssistants('project-1', { fabricationAssistantIds: [ben, ana] }, leadId))
      .rejects.toThrow('still on PRJ-2026-00051');
    expect(mocks.projectFindOneAndUpdate).not.toHaveBeenCalled();
  });
});

describe('updateProject delivery type authorization', () => {
  it('allows only admins to change delivery type', async () => {
    const project = {
      _id: 'project-1',
      status: ProjectStatus.SUBMITTED,
      deliveryType: DeliveryType.SHOP_FABRICATED,
      save: vi.fn(),
    };
    mocks.projectFindById.mockResolvedValue(project);

    await expect(updateProject(
      'project-1',
      { deliveryType: DeliveryType.ON_SITE_INSTALLATION },
      actorId,
      undefined,
      undefined,
      [Role.SALES_STAFF],
    )).rejects.toThrow('Only an admin can change the delivery type');

    await updateProject(
      'project-1',
      { deliveryType: DeliveryType.ON_SITE_INSTALLATION },
      'admin-1',
      undefined,
      undefined,
      [Role.ADMIN],
    );
    expect(project.deliveryType).toBe(DeliveryType.ON_SITE_INSTALLATION);
    expect(project.save).toHaveBeenCalled();
  });
});

describe('selectPaymentPlan for a project with several items', () => {
  const items = [
    { _id: 'item-1', title: 'Gate', status: ProjectStatus.APPROVED },
    { _id: 'item-2', title: 'Railing', status: ProjectStatus.APPROVED },
  ];
  const quotation = (total: number, status = 'approved') => ({ status, quotationReviewStatus: 'sent_to_customer', quotation: { total } });
  let project: Record<string, any>;

  beforeEach(() => {
    vi.resetAllMocks();
    project = { _id: 'project-1', title: 'Gate and railing', customerId: { _id: actorId }, status: ProjectStatus.APPROVED, save: vi.fn() };
    const query = { populate: vi.fn() };
    query.populate.mockReturnValue(query);
    Object.assign(query, { then: (resolve: (value: unknown) => unknown) => Promise.resolve(project).then(resolve) });
    mocks.projectFindById.mockReturnValue(query);
    mocks.projectItemFind.mockReturnValue({ sort: vi.fn().mockResolvedValue(items), select: vi.fn().mockResolvedValue(items) });
    mocks.projectUpdateOne.mockImplementation(async (_filter, update) => Object.assign(project, update.$set));
    mocks.paymentPlanFind.mockResolvedValue([]);
    mocks.paymentPlanInsertMany.mockImplementation(async (docs) => docs);
    mocks.auditCreate.mockResolvedValue({});
  });

  it('creates one combined plan for every item instead of one plan per item', async () => {
    const totals: Record<string, number> = { 'item-1': 1000, 'item-2': 2000 };
    mocks.blueprintFindOne.mockImplementation((filter) => ({ sort: vi.fn().mockResolvedValue(quotation(totals[filter.projectItemId]!)) }));

    const result = await selectPaymentPlan('project-1', { paymentType: 'full' } as any, actorId);

    expect(mocks.paymentPlanInsertMany).toHaveBeenCalledOnce();
    expect(result.paymentPlans).toHaveLength(1);
    expect(result.paymentPlan).toMatchObject({ projectId: 'project-1', totalAmount: 3000, isPayInFull: true });
    expect(result.paymentPlan).not.toHaveProperty('projectItemId');
    expect(result.paymentPlan!.stages).toHaveLength(1);
    expect(result.paymentPlan!.stages[0]).toMatchObject({ label: 'Full Payment', amount: 3000, remainingBalance: 3000 });
    expect(mocks.projectItemUpdateMany).toHaveBeenCalledWith({ _id: { $in: ['item-1', 'item-2'] }, status: ProjectStatus.APPROVED }, { $set: { status: ProjectStatus.PAYMENT_PENDING } });
    expect(project.status).toBe(ProjectStatus.PAYMENT_PENDING);
    // Realtime (2026-12-04): the cashier/admin Payment Stages chart reloads without a refresh.
    expect(realtimeMocks.emitPaymentStages).toHaveBeenCalledWith('payment_plan_selected', 'project-1');
  });

  it('waits until every item is approved before payment can be chosen', async () => {
    items[1]!.status = ProjectStatus.BLUEPRINT;
    await expect(selectPaymentPlan('project-1', { paymentType: 'full' } as any, actorId)).rejects.toThrow('every item are approved');
    items[1]!.status = ProjectStatus.APPROVED;
    expect(mocks.paymentPlanInsertMany).not.toHaveBeenCalled();
  });

  it('rejects a second plan for the same project', async () => {
    mocks.paymentPlanFind.mockResolvedValue([{ _id: 'plan-1' }]);
    mocks.blueprintFindOne.mockImplementation(() => ({ sort: vi.fn().mockResolvedValue(quotation(1000)) }));
    await expect(selectPaymentPlan('project-1', { paymentType: 'full' } as any, actorId)).rejects.toThrow('already exists for this project');
  });
});

describe('transitionProject to Cancelled (Payment Stages realtime, 2026-12-04)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.auditCreate.mockResolvedValue({});
  });

  it('tells the cashier/admin Payment Stages chart to reload', async () => {
    const project = { _id: 'project-1', title: 'Gate', customerId: 'customer-1', status: ProjectStatus.PAYMENT_PENDING, save: vi.fn() };
    mocks.projectFindById.mockResolvedValue(project);

    await transitionProject('project-1', { status: ProjectStatus.CANCELLED, cancelReason: 'Customer backed out' } as any, actorId);

    expect(project.status).toBe(ProjectStatus.CANCELLED);
    expect(realtimeMocks.emitPaymentStages).toHaveBeenCalledWith('project_cancelled', 'project-1');
  });

  it('stays quiet for other status changes', async () => {
    const project = { _id: 'project-1', title: 'Gate', customerId: 'customer-1', status: ProjectStatus.PAYMENT_PENDING, save: vi.fn() };
    mocks.projectFindById.mockResolvedValue(project);

    await transitionProject('project-1', { status: ProjectStatus.BLUEPRINT } as any, actorId);

    expect(realtimeMocks.emitPaymentStages).not.toHaveBeenCalled();
  });
});

describe('scheduleProjectOcular', () => {
  let project: Record<string, any>;
  const visit = { date: '2026-11-12', slotCode: '09:00' as const, customerLocation: site, formattedAddress: 'Calamba, Laguna' };

  beforeEach(() => {
    vi.resetAllMocks();
    project = {
      _id: 'project-1', projectNumber: 'RMV-2026-0001', title: 'Gate project', appointmentId,
      customerId: { toString: () => customerId }, salesStaffId: { toString: () => actorId },
      status: ProjectStatus.DRAFT, contractStatus: ContractStatus.UPLOADED,
      serviceType: 'gates', serviceTypes: ['gates'], save: vi.fn(),
    };
    mocks.projectFindById.mockResolvedValue(project);
    mocks.appointmentFindById.mockResolvedValue(appointment());
    mocks.reportFind.mockReturnValue({ sort: vi.fn().mockResolvedValue([
      { _id: 'report-1', serviceType: 'gates', visitType: 'consultation', save: vi.fn() },
    ]) });
    mocks.prepareOcularSchedule.mockResolvedValue(actorId);
    mocks.resolveOcularVisitData.mockResolvedValue(siteData);
    mocks.appointmentCreate.mockImplementation(async (payload) => ({ _id: 'ocular-appointment-1', ...payload }));
    mocks.projectItemFindOneAndUpdate.mockImplementation(async (_filter, update) => ({
      _id: 'item-1', ...update.$setOnInsert, ...update.$set, save: vi.fn(),
    }));
  });

  it('is blocked until the signed contract is uploaded', async () => {
    project.contractStatus = ContractStatus.MISSING;
    await expect(scheduleProjectOcular('project-1', visit, actorId, [Role.SALES_STAFF]))
      .rejects.toThrow('Upload the signed contract first');
    expect(mocks.appointmentCreate).not.toHaveBeenCalled();
  });

  it('creates the confirmed ocular appointment once the contract is uploaded', async () => {
    await scheduleProjectOcular('project-1', visit, actorId, [Role.SALES_STAFF]);
    expect(mocks.prepareOcularSchedule).toHaveBeenCalledWith(expect.objectContaining({ customerId, date: '2026-11-12', slotCode: '09:00' }));
    expect(mocks.appointmentCreate).toHaveBeenCalledWith(expect.objectContaining({
      type: 'ocular', status: AppointmentStatus.CONFIRMED, salesStaffId: actorId, sourceConsultationAppointmentId: appointmentId,
    }));
    expect(project.ocularAppointmentId).toBe('ocular-appointment-1');
    expect(project.status).toBe(ProjectStatus.DRAFT);
  });

  it('refuses to schedule a second ocular visit', async () => {
    project.ocularAppointmentId = 'ocular-1';
    await expect(scheduleProjectOcular('project-1', visit, actorId, [Role.SALES_STAFF]))
      .rejects.toThrow('already scheduled');
  });

  // 2026-11-28: the user chose to notify the sales staff member even for their own visit, so it
  // shows under their Assigned filter (an exception to "never notify the actor").
  it('notifies the sales staff member who schedules their own visit, once', async () => {
    await scheduleProjectOcular('project-1', visit, actorId, [Role.SALES_STAFF]);
    expect(mocks.prepareOcularSchedule).toHaveBeenCalledWith(expect.objectContaining({ salesStaffId: actorId }));
    const ocularNotices = vi.mocked(createAndSendNotification).mock.calls.filter((call) => call[2] === 'Ocular Visit Assigned');
    expect(ocularNotices).toEqual([
      [actorId, 'appointment', 'Ocular Visit Assigned', expect.stringContaining('Gate project'), '/appointments/ocular-appointment-1'],
    ]);
  });

  it('always gives the ocular visit to the project own sales staff; a staff sent by an old client is ignored', async () => {
    const otherStaffId = 'dddddddddddddddddddddddd';
    mocks.resolveOcularVisitData.mockResolvedValue({ ...siteData, travelDurationMinutes: 55 });

    // No staff choice (2026-12-02): the request schema strips it, and the service never reads it.
    expect(scheduleProjectOcularSchema.parse({ ...visit, salesStaffId: otherStaffId })).not.toHaveProperty('salesStaffId');
    // Only an appointment agent can hand the visit to someone else, after it is scheduled.
    await scheduleProjectOcular('project-1', { ...visit, salesStaffId: otherStaffId } as never, actorId, [Role.SALES_STAFF]);
    expect(mocks.prepareOcularSchedule).toHaveBeenCalledWith(expect.objectContaining({
      salesStaffId: actorId,
      // The site pin goes along, so this ocular can be chained with the staff's other oculars that day.
      route: { travelDurationMinutes: 55, distanceKm: 40, customerLocation: siteData.customerLocation },
    }));
    expect(mocks.auditCreate).toHaveBeenCalledWith(expect.objectContaining({
      action: AuditAction.PROJECT_UPDATED,
      details: expect.objectContaining({ action: 'ocular_scheduled', ocularStaffId: actorId }),
    }));
  });
});

// Notifications per role 2026-11-28: engineers hear only their own change (Assigned).
describe('assignEngineers notices', () => {
  const kept = 'eeeeeeeeeeeeeeeeeeeeeeee';
  const joining = 'ffffffffffffffffffffffff';
  const removed = 'dddddddddddddddddddddddd';

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.projectFindById.mockResolvedValue({
      _id: 'project-1', title: 'Railings', status: ProjectStatus.BLUEPRINT, contractStatus: ContractStatus.UPLOADED,
      engineerIds: [kept, removed, actorId], save: vi.fn(),
    });
    mocks.userFind.mockResolvedValue([{ _id: kept }, { _id: joining }]);
    // The project's items as returned (none here).
    mocks.reportFind.mockReturnValue({ sort: vi.fn().mockResolvedValue([]) });
    const items: any = { populate: () => items, sort: () => items, lean: async () => [] };
    items.then = (resolve: (value: unknown[]) => unknown) => Promise.resolve([]).then(resolve);
    mocks.projectItemFind.mockReturnValue(items);
    mocks.auditCreate.mockResolvedValue({});
  });

  it('assigns only the new engineer; the removed one is told, the actor never', async () => {
    await assignEngineers('project-1', { engineerIds: [kept, joining] }, actorId);

    const assigned = vi.mocked(createAndSendNotification).mock.calls.filter((call) => call[2] === 'Project Assigned');
    expect(assigned.map((call) => call[0])).toEqual([joining]);
    expect(vi.mocked(notifyUsers).mock.calls.filter((call) => call[2] === 'Project Assignment Changed')).toEqual([[
      [removed, actorId], 'system', 'Project Assignment Changed',
      'You are no longer assigned to project "Railings".', '/projects/project-1', { excludeUserId: actorId },
    ]]);
  });
});

describe('assignDeliveryCrew', () => {
  let project: Record<string, any>;
  const crewIds = ['ffffffffffffffffffffffff', 'eeeeeeeeeeeeeeeeeeeeeeee'];
  const usersFound = (count: number) => mocks.userFind.mockReturnValue({
    select: vi.fn().mockResolvedValue(crewIds.slice(0, count).map((_id) => ({ _id }))),
  });

  beforeEach(() => {
    vi.resetAllMocks();
    project = {
      _id: 'project-1', title: 'Gate project', status: ProjectStatus.FABRICATION,
      customerId: { toString: () => 'customer-1' },
      engineerIds: [{ toString: () => actorId }],
      fabricationLeadId: { toString: () => 'lead-1' },
      fabricationAssistantIds: [], deliveryCrewIds: [],
      deliveryType: DeliveryType.ON_SITE_INSTALLATION,
      save: vi.fn(),
    };
    mocks.projectFindById.mockResolvedValue(project);
    usersFound(2);
    scheduling.isDeliveryDateUnlocked.mockResolvedValue(true);
  });

  it('saves the crew and the delivery date without touching the project status', async () => {
    await assignDeliveryCrew('project-1', { deliveryCrewIds: crewIds, deliveryDate: '2026-11-25' }, actorId, [Role.ENGINEER]);

    expect(project.deliveryCrewIds).toEqual(crewIds);
    // No drive time / distance is computed any more.
    expect(project.deliverySchedule).toMatchObject({ date: '2026-11-25', distanceKm: null, travelDurationMinutes: null });
    expect(scheduling.computeRoute).not.toHaveBeenCalled();
    expect(project.status).toBe(ProjectStatus.FABRICATION);
    expect(project.save).toHaveBeenCalledOnce();
    expect(scheduling.assertDeliveryDateAllowed).toHaveBeenCalledWith('2026-11-25');
    const busyMessage = 'Another crew assignment for this person on this date is being saved right now. Please try again in a moment.';
    expect(scheduling.acquireStaffLock.mock.calls).toEqual([crewIds[1], crewIds[0]].map((staffId) => [
      { held: [] }, { staffId, date: '2026-11-25', slot: 'delivery-day' }, actorId, busyMessage,
    ]));
    expect(scheduling.acquireStaffLock.mock.invocationCallOrder[1]).toBeLessThan(scheduling.assertDeliveryCrewFree.mock.invocationCallOrder[0]);
    expect(scheduling.assertDeliveryCrewFree).toHaveBeenCalledWith('project-1', crewIds, '2026-11-25');
    expect(mocks.auditCreate).toHaveBeenCalledWith(expect.objectContaining({
      action: AuditAction.DELIVERY_CREW_ASSIGNED,
      details: { deliveryCrewIds: crewIds, previousCrewIds: [], deliveryDate: '2026-11-25', previousDeliveryDate: null },
    }));
    // The customer is asked to confirm the date; the new crew and the lead are told.
    const notified = vi.mocked(createAndSendNotification).mock.calls.map((call) => call[0]);
    expect(notified).toEqual(['customer-1', ...crewIds, 'lead-1']);
  });

  it('only notifies people newly added to the crew when the date stays the same', async () => {
    project.deliveryCrewIds = [{ toString: () => crewIds[0] }];
    project.deliverySchedule = { date: '2026-11-25' };
    await assignDeliveryCrew('project-1', { deliveryCrewIds: crewIds, deliveryDate: '2026-11-25' }, actorId, [Role.ENGINEER]);

    const notified = vi.mocked(createAndSendNotification).mock.calls.map((call) => call[0]);
    expect(notified).toEqual([crewIds[1], 'lead-1']);
    // An unchanged (possibly past) date is not re-checked.
    expect(scheduling.assertDeliveryDateAllowed).not.toHaveBeenCalled();
  });

  it('tells a person taken off the crew (Assigned), never the actor', async () => {
    const removed = 'dddddddddddddddddddddddd';
    project.deliveryCrewIds = [{ toString: () => crewIds[0] }, { toString: () => removed }];
    project.deliverySchedule = { date: '2026-11-25' };
    usersFound(1);
    await assignDeliveryCrew('project-1', { deliveryCrewIds: [crewIds[0]!], deliveryDate: '2026-11-25' }, actorId, [Role.ENGINEER]);

    expect(vi.mocked(notifyUsers).mock.calls.filter((call) => call[2] === 'Installation Assignment Changed')).toEqual([[
      [removed], 'fabrication', 'Installation Assignment Changed',
      'You were removed from the installation crew for project "Gate project".', '/projects/project-1', { excludeUserId: actorId },
    ]]);
  });

  it('asks the customer to confirm again when the date changes', async () => {
    project.deliverySchedule = { date: '2026-11-25' };
    project.installationConfirmedAt = new Date();
    await assignDeliveryCrew('project-1', { deliveryCrewIds: crewIds, deliveryDate: '2026-11-27' }, actorId, [Role.ENGINEER]);

    expect(project.installationConfirmedAt).toBeNull();
    expect(mocks.projectItemUpdateMany).toHaveBeenCalledWith({ projectId: 'project-1' }, { $set: { installationConfirmedAt: null } });
    expect(project.deliverySchedule.date).toBe('2026-11-27');
  });

  it('does not save when a crew member already has a delivery that day', async () => {
    scheduling.assertDeliveryCrewFree.mockRejectedValueOnce(new Error('already has a delivery on Nov 25, 2026'));
    await expect(assignDeliveryCrew('project-1', { deliveryCrewIds: crewIds, deliveryDate: '2026-11-25' }, actorId, [Role.ENGINEER]))
      .rejects.toThrow('already has a delivery');
    expect(project.save).not.toHaveBeenCalled();
  });

  it('keeps the date locked until fabrication reaches the unlock stage', async () => {
    scheduling.isDeliveryDateUnlocked.mockResolvedValue(false);
    await expect(assignDeliveryCrew('project-1', { deliveryCrewIds: crewIds, deliveryDate: '2026-11-25' }, actorId, [Role.ENGINEER]))
      .rejects.toThrow('opens once fabrication reaches Quality Check');
    expect(project.save).not.toHaveBeenCalled();

    project.deliveryType = DeliveryType.SHOP_FABRICATED;
    await expect(assignDeliveryCrew('project-1', { deliveryCrewIds: [], deliveryDate: '2026-11-25' }, actorId, [Role.ENGINEER]))
      .rejects.toThrow('opens once fabrication reaches Quality Check');
  });

  it('lets an already-set date be re-saved (e.g. a crew change) while locked', async () => {
    scheduling.isDeliveryDateUnlocked.mockResolvedValue(false);
    project.deliverySchedule = { date: '2026-11-25' };
    await assignDeliveryCrew('project-1', { deliveryCrewIds: crewIds, deliveryDate: '2026-11-25' }, actorId, [Role.ENGINEER]);
    expect(project.save).toHaveBeenCalledOnce();
  });

  it('needs an installation crew for on-site installation', async () => {
    await expect(assignDeliveryCrew('project-1', { deliveryCrewIds: [], deliveryDate: '2026-11-25' }, actorId, [Role.ENGINEER]))
      .rejects.toThrow('Select at least one installation crew member');
    expect(project.save).not.toHaveBeenCalled();
  });

  it('saves only the delivery date for shop work (third-party courier, no crew)', async () => {
    project.deliveryType = DeliveryType.SHOP_FABRICATED;
    await assignDeliveryCrew('project-1', { deliveryCrewIds: crewIds, deliveryDate: '2026-11-25' }, actorId, [Role.ENGINEER]);

    expect(project.deliveryCrewIds).toEqual([]);
    expect(project.deliverySchedule).toMatchObject({ date: '2026-11-25' });
    expect(mocks.userFind).not.toHaveBeenCalled();
    expect(scheduling.acquireStaffLock).not.toHaveBeenCalled();
    const notified = vi.mocked(createAndSendNotification).mock.calls.map((call) => call[0]);
    expect(notified).toEqual(['customer-1', 'lead-1']);
    // The customer confirms a delivery once the order is received, not the schedule.
    const [, , title, message] = vi.mocked(createAndSendNotification).mock.calls[0]!;
    expect(title).toBe('Delivery Scheduled');
    expect(message).toContain('confirm in the project once you receive your order');
  });

  it('needs the fabrication team first', async () => {
    project.fabricationLeadId = undefined;
    await expect(assignDeliveryCrew('project-1', { deliveryCrewIds: crewIds, deliveryDate: '2026-11-25' }, actorId, [Role.ENGINEER]))
      .rejects.toThrow('Assign the fabrication team first');
    expect(project.save).not.toHaveBeenCalled();
  });

  it('is refused for an engineer who is not assigned to the project', async () => {
    await expect(assignDeliveryCrew('project-1', { deliveryCrewIds: crewIds, deliveryDate: '2026-11-25' }, 'another-engineer', [Role.ENGINEER]))
      .rejects.toThrow('Only the assigned engineer');
  });

  it('is refused once the project is completed', async () => {
    project.status = ProjectStatus.COMPLETED;
    await expect(assignDeliveryCrew('project-1', { deliveryCrewIds: crewIds, deliveryDate: '2026-11-25' }, actorId, [Role.ADMIN]))
      .rejects.toThrow('before the project is completed');
  });

  it('rejects a crew member who is not active fabrication staff', async () => {
    usersFound(1);
    await expect(assignDeliveryCrew('project-1', { deliveryCrewIds: crewIds, deliveryDate: '2026-11-25' }, actorId, [Role.ENGINEER]))
      .rejects.toThrow('One or more crew member IDs are invalid');
    expect(scheduling.acquireStaffLock).not.toHaveBeenCalled();
    expect(project.save).not.toHaveBeenCalled();
  });
});

describe('confirmInstallation (customer confirmation)', () => {
  let project: Record<string, any>;
  let item: Record<string, any>;
  const latestStatus = (status: string | null) => fabUpdateFindOne.mockReturnValue({
    sort: () => ({ select: () => ({ lean: async () => (status ? { status } : null) }) }),
  });

  beforeEach(() => {
    vi.resetAllMocks();
    project = {
      _id: 'project-1', title: 'Cart project', status: ProjectStatus.FABRICATION,
      customerId: { _id: { toString: () => customerId }, firstName: 'Maria', lastName: 'Cruz' },
      fabricationLeadId: { _id: 'lead-1' },
      deliveryType: DeliveryType.SHOP_FABRICATED,
      deliverySchedule: { date: '2026-11-25' },
      installationConfirmedAt: null,
      save: vi.fn(),
    };
    item = { _id: { toString: () => 'item-1' }, title: 'Food cart', installationConfirmedAt: null, save: vi.fn() };
    mocks.projectFindById.mockReturnValue({ populate: () => ({ populate: async () => project }) });
    // Chainable + awaitable, for both the item lookup and attachProjectItems' populated reload.
    const itemQuery: Record<string, any> = {
      sort: () => itemQuery, populate: () => itemQuery, select: () => itemQuery, lean: () => itemQuery,
      then: (resolve: (items: unknown[]) => unknown) => resolve([item]),
    };
    mocks.projectItemFind.mockReturnValue(itemQuery);
    mocks.reportFind.mockReturnValue({ sort: async () => [] });
  });

  it('refuses a delivery confirmation before the order is out for delivery', async () => {
    latestStatus('quality_check');

    await expect(confirmInstallation('project-1', customerId, [Role.CUSTOMER]))
      .rejects.toThrow('You can confirm once your order is out for delivery.');
    expect(item.save).not.toHaveBeenCalled();
    expect(project.save).not.toHaveBeenCalled();
  });

  it('records that the customer received the delivery once it is Ready for Delivery', async () => {
    latestStatus('ready_for_delivery');

    await confirmInstallation('project-1', customerId, [Role.CUSTOMER]);

    expect(item.installationConfirmedAt).toBeInstanceOf(Date);
    expect(project.installationConfirmedAt).toBeInstanceOf(Date);
    const [recipient, , title, message] = vi.mocked(createAndSendNotification).mock.calls[0]!;
    expect(recipient).toBe('lead-1');
    expect(title).toBe('Order Received');
    expect(message).toContain('You may now mark it as Done.');
  });

  it('lets an on-site customer confirm the schedule before Installation, without the delivery check', async () => {
    project.deliveryType = DeliveryType.ON_SITE_INSTALLATION;

    await confirmInstallation('project-1', customerId, [Role.CUSTOMER]);

    expect(fabUpdateFindOne).not.toHaveBeenCalled();
    expect(item.installationConfirmedAt).toBeInstanceOf(Date);
    const [, , title, message] = vi.mocked(createAndSendNotification).mock.calls[0]!;
    expect(title).toBe('Installation Confirmed');
    expect(message).toContain('You may now proceed to Installation.');
  });
});

describe('listFabricationStaffWorkload', () => {
  afterEach(() => vi.useRealTimers());
  const leanChain = (rows: unknown[]) => ({
    select: vi.fn().mockReturnValue({ sort: vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue(rows) }) }),
  });

  const latestUpdate = (projectId: string, status: string) => ({ _id: { projectId, projectItemId: null }, status });
  /** Projects in the workshop (fabrication) and reservations (payment pending) come from two queries. */
  const projectsByStatus = (workshop: unknown[], reserved: unknown[] = []) => (filter: { status: unknown }) =>
    leanChain(filter.status === ProjectStatus.PAYMENT_PENDING ? reserved : workshop);
  const plans = (rows: unknown[]) => ({ select: vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue(rows) }) });

  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-18T02:00:00Z'));
    // Projects without items use their project-level fabrication track.
    mocks.projectItemFind.mockReturnValue({ select: vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue([]) }) });
    mocks.paymentPlanFind.mockReturnValue(plans([]));
  });

  it('marks each fabricator available, busy, or on leave with the projects they are on', async () => {
    mocks.userFind.mockReturnValue(leanChain([
      { _id: 'free', firstName: 'Ana', lastName: 'Reyes' },
      { _id: 'busy', firstName: 'Juan', lastName: 'Cruz' },
      { _id: 'leave', firstName: 'Maria', lastName: 'Santos', availabilityStatus: StaffAvailabilityStatus.ON_LEAVE, availabilityNote: 'Back Monday' },
    ]));
    mocks.projectFind.mockImplementation(projectsByStatus(
      [{ _id: 'project-1', projectNumber: 'PRJ-2026-00001', title: 'Gate', status: ProjectStatus.FABRICATION, fabricationLeadId: 'busy', fabricationAssistantIds: ['leave'], deliveryCrewIds: ['busy'] }],
      [{ _id: 'project-2', projectNumber: 'PRJ-2026-00002', title: 'Railings', status: ProjectStatus.PAYMENT_PENDING, fabricationLeadId: 'other', fabricationAssistantIds: ['busy'] }],
    ));
    mocks.paymentPlanFind.mockReturnValue(plans([{ projectId: 'project-2', stages: [{ status: 'verified' }] }]));

    const staff = await listFabricationStaffWorkload();

    // Only fabrication is workshop load (QA 2026-11-30); a team chosen before the start is listed apart.
    expect(mocks.projectFind.mock.calls[0]![0].status).toEqual({ $in: [ProjectStatus.FABRICATION] });
    expect(mocks.projectFind.mock.calls[1]![0].status).toBe(ProjectStatus.PAYMENT_PENDING);
    expect(staff.map((member) => [member._id, member.workloadStatus, member.activeProjectCount])).toEqual([
      ['free', 'available', 0],
      ['busy', 'busy', 1],
      ['leave', 'on_leave', 1],
    ]);
    expect(staff[1]!.activeProjects).toEqual([
      expect.objectContaining({ _id: 'project-1', projectNumber: 'PRJ-2026-00001', title: 'Gate', status: ProjectStatus.FABRICATION, roles: ['lead', 'delivery_crew'], stageIndex: 0 }),
    ]);
    expect(staff[1]!.reservedProjects).toEqual([{ _id: 'project-2', projectNumber: 'PRJ-2026-00002', title: 'Railings', role: 'assistant', paid: true }]);
    // Only a paid reservation as lead makes it their next project.
    expect(staff.map((member) => member.hasPaidReservation)).toEqual([false, false, false]);
  });

  it('lists free fabricators first, then the eligible ones, then the busy ones furthest along', async () => {
    mocks.userFind.mockReturnValue(leanChain([
      { _id: 'ana', firstName: 'Ana', lastName: 'A' },
      { _id: 'ben', firstName: 'Ben', lastName: 'B' },
      { _id: 'cy', firstName: 'Cy', lastName: 'C' },
      { _id: 'dee', firstName: 'Dee', lastName: 'D' },
      { _id: 'eve', firstName: 'Eve', lastName: 'E' },
    ]));
    mocks.projectFind.mockImplementation(projectsByStatus([
      { _id: 'p-late', projectNumber: 'PRJ-1', status: ProjectStatus.FABRICATION, deliveryType: DeliveryType.SHOP_FABRICATED, fabricationLeadId: 'ana', fabricationAssistantIds: [], deliveryCrewIds: [], estimatedCompletionDate: new Date('2026-12-10') },
      { _id: 'p-soon', projectNumber: 'PRJ-2', status: ProjectStatus.FABRICATION, deliveryType: DeliveryType.SHOP_FABRICATED, fabricationLeadId: 'ben', fabricationAssistantIds: [], deliveryCrewIds: [], estimatedCompletionDate: new Date('2026-11-22') },
      { _id: 'p-nodate', projectNumber: 'PRJ-3', status: ProjectStatus.FABRICATION, fabricationLeadId: 'cy', fabricationAssistantIds: [], deliveryCrewIds: [] },
      { _id: 'p-crew', projectNumber: 'PRJ-4', status: ProjectStatus.FABRICATION, fabricationLeadId: 'x', fabricationAssistantIds: [], deliveryCrewIds: ['dee'] },
    ], [
      { _id: 'p-reserved', projectNumber: 'PRJ-5', title: 'Gate', status: ProjectStatus.PAYMENT_PENDING, fabricationLeadId: 'eve', fabricationAssistantIds: [] },
    ]));
    mocks.paymentPlanFind.mockReturnValue(plans([{ projectId: 'p-reserved', stages: [{ status: 'verified' }] }]));
    fabUpdateAggregate.mockResolvedValue([latestUpdate('p-soon', 'quality_check'), latestUpdate('p-late', 'cutting')]);

    const staff = await listFabricationStaffWorkload();

    // Free for workshop work (Dee is only on a delivery crew, Eve only has a reservation), then Ben
    // whose project reached Quality Check, then the busy ones furthest along (Ana cutting, Cy not started).
    expect(staff.map((member) => member._id)).toEqual(['dee', 'eve', 'ben', 'ana', 'cy']);
    expect(staff.map((member) => member.teamStatus)).toEqual(['free', 'free', 'finishing', 'busy', 'busy']);
    expect(staff[2]!.activeProjects[0]).toMatchObject({ currentStage: 'quality_check', stageIndex: 6, stageCount: 8, progressPercent: 75, nearCompletion: true });
    expect(staff[3]!.activeProjects[0]).toMatchObject({ currentStage: 'cutting', nearCompletion: false });
    expect(staff[2]!.freeAt).toEqual(new Date('2026-11-22'));
    expect(staff[4]!.freeAt).toBeNull();
    // Eve's paid reservation is her next project: not load, but the line skips her.
    expect(staff[1]).toMatchObject({
      workloadStatus: 'available', activeProjectCount: 0, hasPaidReservation: true,
      reservedProjects: [{ _id: 'p-reserved', projectNumber: 'PRJ-5', title: 'Gate', role: 'lead', paid: true }],
    });
  });

  it('lists eligible fabricators by how far their current project is, never by its target date', async () => {
    mocks.userFind.mockReturnValue(leanChain([
      { _id: 'qc', firstName: 'Ana', lastName: 'QC' },
      { _id: 'rfd', firstName: 'Ben', lastName: 'Delivery' },
      { _id: 'weld', firstName: 'Cy', lastName: 'Welding' },
      { _id: 'cut', firstName: 'Dee', lastName: 'Cutting' },
    ]));
    const shop = { status: ProjectStatus.FABRICATION, deliveryType: DeliveryType.SHOP_FABRICATED, fabricationAssistantIds: [], deliveryCrewIds: [] };
    mocks.projectFind.mockImplementation(projectsByStatus([
      { _id: 'p-qc', projectNumber: 'PRJ-1', ...shop, fabricationLeadId: 'qc', estimatedCompletionDate: new Date('2026-11-29') },
      { _id: 'p-rfd', projectNumber: 'PRJ-2', ...shop, fabricationLeadId: 'rfd', estimatedCompletionDate: new Date('2026-12-05') },
      // Target date already passed: still locked until it reaches Quality Check (QA 2026-12-04).
      { _id: 'p-weld', projectNumber: 'PRJ-3', ...shop, fabricationLeadId: 'weld', estimatedCompletionDate: new Date('2026-03-30') },
      { _id: 'p-cut', projectNumber: 'PRJ-4', ...shop, fabricationLeadId: 'x', fabricationAssistantIds: ['cut'], estimatedCompletionDate: new Date('2026-12-30') },
    ]));
    fabUpdateAggregate.mockResolvedValue([
      latestUpdate('p-qc', 'quality_check'), latestUpdate('p-rfd', 'ready_for_delivery'),
      latestUpdate('p-weld', 'welding'), latestUpdate('p-cut', 'cutting'),
    ]);

    const staff = await listFabricationStaffWorkload();

    expect(staff.map((member) => [member._id, member.teamStatus, member.progressPercent])).toEqual([
      ['rfd', 'finishing', 90], ['qc', 'finishing', 75], ['weld', 'busy', 35], ['cut', 'busy', 20],
    ]);
    expect(staff[2]).toMatchObject({ currentProjectId: 'p-weld' });
    expect(staff[2]!.activeProjects[0]).toMatchObject({
      deliveryType: DeliveryType.SHOP_FABRICATED, averagePercent: 35, nearCompletion: false,
      tracks: [{ itemId: null, title: null, currentStage: 'welding', stageIndex: 3, stageCount: 8 }],
    });
    expect(staff[3]!.activeProjects[0]!.roles).toEqual(['assistant']);
  });

  it('takes the project still in the workshop as the current one, and averages all its items', async () => {
    mocks.userFind.mockReturnValue(leanChain([{ _id: 'mark', firstName: 'Mark', lastName: 'Lim' }]));
    const shop = { status: ProjectStatus.FABRICATION, deliveryType: DeliveryType.SHOP_FABRICATED, fabricationAssistantIds: [], deliveryCrewIds: [] };
    mocks.projectFind.mockImplementation(projectsByStatus([
      { _id: 'p-old', projectNumber: 'PRJ-1', ...shop, fabricationLeadId: 'mark' },
      { _id: 'p-now', projectNumber: 'PRJ-2', ...shop, fabricationLeadId: 'mark' },
    ]));
    mocks.projectItemFind.mockReturnValue({ select: vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue([
      { _id: 'i-rail', projectId: 'p-now', title: 'Railings' },
      { _id: 'i-gate', projectId: 'p-now', title: 'Gate' },
    ]) }) });
    fabUpdateAggregate.mockResolvedValue([
      latestUpdate('p-old', 'done'),
      { _id: { projectId: 'p-now', projectItemId: 'i-rail' }, status: 'quality_check' },
      { _id: { projectId: 'p-now', projectItemId: 'i-gate' }, status: 'welding' },
    ]);

    const [mark] = await listFabricationStaffWorkload();

    // Railings at Quality Check, Gate in Welding: not eligible yet; milestones (75 + 35) / 2 = 55%.
    expect(mark).toMatchObject({ teamStatus: 'busy', currentProjectId: 'p-now', progressPercent: 55 });
    expect(mark!.activeProjects.find((project) => project._id === 'p-now')!.tracks).toEqual([
      expect.objectContaining({ title: 'Railings', currentStage: 'quality_check', stageIndex: 6 }),
      expect.objectContaining({ title: 'Gate', currentStage: 'welding', stageIndex: 3 }),
    ]);
  });

  it('gives each project its own % (the picker row shows the % of the project number on it)', async () => {
    mocks.userFind.mockReturnValue(leanChain([{ _id: 'andrew', firstName: 'Andrew', lastName: 'Medina' }]));
    const shop = { status: ProjectStatus.FABRICATION, deliveryType: DeliveryType.SHOP_FABRICATED, deliveryCrewIds: [] };
    mocks.projectFind.mockImplementation(projectsByStatus([
      { _id: 'p-old', projectNumber: 'PRJ-1', ...shop, fabricationLeadId: 'x', fabricationAssistantIds: ['andrew'] },
      { _id: 'p-now', projectNumber: 'PRJ-2', ...shop, fabricationLeadId: 'andrew', fabricationAssistantIds: [] },
    ]));
    mocks.projectItemFind.mockReturnValue({ select: vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue([
      { _id: 'i-sink', projectId: 'p-old', title: 'Sink' },
      { _id: 'i-rail', projectId: 'p-now', title: 'Railings' },
      { _id: 'i-gate', projectId: 'p-now', title: 'Gate' },
    ]) }) });
    fabUpdateAggregate.mockResolvedValue([
      { _id: { projectId: 'p-old', projectItemId: 'i-sink' }, status: 'quality_check' },
      // Gate has no update yet (queued = 0%).
      { _id: { projectId: 'p-now', projectItemId: 'i-rail' }, status: 'ready_for_delivery' },
    ]);

    const [andrew] = await listFabricationStaffWorkload();

    const percentOf = (id: string) => andrew!.activeProjects.find((project) => project._id === id)!.averagePercent;
    expect(percentOf('p-old')).toBe(75); // single item at Quality Check
    expect(percentOf('p-now')).toBe(45); // Ready for Delivery 90 + queued 0
    expect(andrew).toMatchObject({ teamStatus: 'busy', currentProjectId: 'p-now', progressPercent: 45 });
  });

  it('returns an empty list when there is no fabrication staff', async () => {
    mocks.userFind.mockReturnValue(leanChain([]));
    expect(await listFabricationStaffWorkload()).toEqual([]);
    expect(mocks.projectFind).not.toHaveBeenCalled();
  });
});
