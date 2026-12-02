/**
 * End-to-end service flow against a REAL, throwaway MongoDB database:
 * consultation → consultation report → project → signed contract → schedule ocular →
 * ocular report → project detail (sales staff + engineer) → assign engineer.
 *
 * Skipped unless RMV_MONGO_TEST_URI points at a local database, e.g.
 *   RMV_MONGO_TEST_URI=mongodb://127.0.0.1:27017/rmv_repro npx vitest run project-ocular-flow
 * The database named in the URI is dropped before and after the run. Never point it at real data.
 * With other real-DB test files, run them one at a time (--no-file-parallelism): they share the database.
 * Only outside services (notifications, email, maps, file storage, payments) are stubbed.
 */
import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const stubAll = vi.hoisted(() => (module: Record<string, unknown>) => Object.fromEntries(
  Object.entries(module).map(([key, value]) => [key, typeof value === 'function' ? vi.fn() : value]),
));

vi.mock('../notifications/socket.service.js', async (importOriginal) => stubAll(await importOriginal()));
vi.mock('../notifications/email.service.js', async (importOriginal) => stubAll(await importOriginal()));
vi.mock('../../services/contract.service.js', async (importOriginal) => stubAll(await importOriginal()));
vi.mock('../../services/paymongo.service.js', async (importOriginal) => stubAll(await importOriginal()));
vi.mock('../../utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../uploads/upload.service.js', async (importOriginal) => ({
  ...stubAll(await importOriginal()),
  verifyFileExists: vi.fn(async () => true),
  generateDownloadUrl: vi.fn(async () => 'https://files.test/download'),
}));
vi.mock('../maps/maps.service.js', async (importOriginal) => ({
  ...stubAll(await importOriginal()),
  assertOcularLocationAccepted: vi.fn(async () => undefined),
  reverseGeocode: vi.fn(async () => ({ formattedAddress: 'Makati City, Metro Manila' })),
  computeOcularFee: vi.fn(async () => ({
    route: { distanceKm: 5, durationMinutes: 18 },
    fee: {
      label: 'Within NCR', baseFee: 0, baseCoveredKm: 0, perKmRate: 0,
      additionalDistanceKm: 0, additionalFee: 0, total: 0, isWithinNCR: true,
    },
  })),
}));

import { Appointment, Project, ProjectItem, SlotLock, User, VisitReport } from '../../models/index.js';
import { AppointmentStatus, AppointmentType, ProjectStatus, Role } from '../../utils/constants.js';
import * as appointments from '../appointments/appointments.service.js';
import * as visitReports from '../visit-reports/visit-reports.service.js';
import * as projects from './projects.service.js';

const MONGO_URI = process.env.RMV_MONGO_TEST_URI;
const DESIGN = {
  id: 'railings-balcony-horizontal',
  name: 'Balcony horizontal stainless railing',
  imageUrl: '/landing/services/railings/07-balcony-horizontal-stainless-railing.png',
  serviceId: 'railings',
  serviceLabel: 'Railings',
  serviceType: 'railings',
};
const SITE = { customerLocation: { lat: 14.55, lng: 121.02 }, formattedAddress: 'Makati City, Metro Manila' };

async function createUser(email: string, roles: Role[]) {
  return User.create({ email, firstName: email.split('@')[0], lastName: 'Test', roles, isActive: true });
}

describe.runIf(Boolean(MONGO_URI))('project ocular flow on a real database (PRJ-2026-00094 repro)', () => {
  let customerId: string;
  let salesId: string;
  let engineerId: string;
  let adminId: string;

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    // Nov 10, 2026, 10:00 AM Manila — the day the QA run completed the Nov 13 consultation early.
    vi.setSystemTime(new Date('2026-11-10T02:00:00Z'));
    await mongoose.connect(MONGO_URI!);
    if (!mongoose.connection.name.includes('repro') && !mongoose.connection.name.includes('test')) {
      throw new Error(`Refusing to use database "${mongoose.connection.name}": its name must contain "repro" or "test".`);
    }
    await mongoose.connection.dropDatabase();
    // The indexes this flow relies on (unique keys included), built exactly as in production.
    for (const model of [User, Appointment, VisitReport, Project, ProjectItem, SlotLock]) await model.syncIndexes();
  }, 60_000);

  afterAll(async () => {
    vi.useRealTimers();
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
    }
  });

  beforeEach(async () => {
    await Promise.all(Object.values(mongoose.connection.collections).map((collection) => collection.deleteMany({})));
    customerId = String((await createUser('customer01@example.test', [Role.CUSTOMER]))._id);
    salesId = String((await createUser('salesstaff01@example.test', [Role.SALES_STAFF]))._id);
    engineerId = String((await createUser('engineer01@example.test', [Role.ENGINEER]))._id);
    adminId = String((await createUser('admin01@example.test', [Role.ADMIN]))._id);
  });

  async function completeConsultation(booking: Record<string, unknown> = {}) {
    const consultation = await Appointment.create({
      customerId,
      type: AppointmentType.OFFICE,
      date: '2026-11-13',
      slotCode: '09:00',
      status: AppointmentStatus.CONFIRMED,
      salesStaffId: salesId,
      bookedBy: customerId,
      serviceTypes: ['railings'],
      selectedDesignTemplates: [DESIGN],
      selectedDesignTemplateId: DESIGN.id,
      selectedDesignTemplateName: DESIGN.name,
      selectedDesignTemplateImageUrl: DESIGN.imageUrl,
      customerSiteDetails: { serviceTypes: ['railings'] },
      ...booking,
    });
    const consultationId = String(consultation._id);

    // Sales staff opens the consultation report (drafts are created on read), fills it, and submits it.
    const drafts = await visitReports.getByAppointment(consultationId);
    expect(drafts.length).toBeGreaterThanOrEqual(1);
    const report = drafts[0]!;
    await visitReports.updateReport(String(report._id), {
      visitType: 'consultation',
      measurements: { length: 420, height: 105 },
      materials: 'SS304',
      finishes: 'Brushed',
      notes: 'Balcony railing, one run.',
      lineItems: [{ label: 'Balcony railing', quantity: 1 }],
      consultationOutcome: 'no_ocular',
      noOcularReason: 'Ocular visit decision moved to project creation.',
      selectedDesignTemplateId: report.selectedDesignTemplateId || undefined,
      selectedDesignTemplateName: report.selectedDesignTemplateName || undefined,
      selectedDesignTemplateImageUrl: report.selectedDesignTemplateImageUrl || undefined,
    } as never, salesId);
    await visitReports.submitReport(String(report._id), salesId);

    const completed = await Appointment.findById(consultationId).lean();
    expect(completed?.status).toBe(AppointmentStatus.COMPLETED);
    return { consultationId, reportId: String(report._id) };
  }

  async function createProjectWithContract(consultationId: string, reportId: string, overrides: Record<string, unknown> = {}) {
    const report = await VisitReport.findById(reportId).lean();
    // Same payload shape the Create Project page sends for a one-item consultation.
    const project = await projects.createProject({
      customerId,
      appointmentId: consultationId,
      title: 'Railings Project',
      serviceType: 'railings',
      serviceTypes: ['railings'],
      visitReportId: reportId,
      additionalItems: [],
      deliveryType: undefined,
      lineItems: report?.lineItems,
      measurementUnit: 'cm',
      selectedDesignTemplateId: report?.selectedDesignTemplateId || DESIGN.id,
      selectedDesignTemplateName: report?.selectedDesignTemplateName || DESIGN.name,
      selectedDesignTemplateImageUrl: report?.selectedDesignTemplateImageUrl || DESIGN.imageUrl,
      materialType: 'SS304',
      finishColor: 'Brushed',
      // The signed contract is uploaded on the Create Project form itself.
      contractFileKey: 'contracts/signed-contract.png',
      contractFileName: 'signed-contract.png',
      contractContentType: 'image/png',
      ...overrides,
    } as never, salesId, undefined, undefined, [Role.SALES_STAFF]);
    return String(project._id);
  }

  it('rejects an ocular on the completed consultation\'s own date, then accepts a valid one', async () => {
    const { consultationId, reportId } = await completeConsultation();
    const projectId = await createProjectWithContract(consultationId, reportId);

    // QA: ocular Nov 13 9 AM, same customer + sales staff as the completed Nov 13 consultation.
    await expect(projects.scheduleProjectOcular(projectId, { date: '2026-11-13', slotCode: '09:00', ...SITE } as never, salesId, [Role.SALES_STAFF]))
      .rejects.toThrow('Choose Nov 16, 2026 or later.');
    expect(await Appointment.countDocuments({ type: AppointmentType.OCULAR })).toBe(0);

    await projects.scheduleProjectOcular(projectId, { date: '2026-11-16', slotCode: '09:00', ...SITE } as never, salesId, [Role.SALES_STAFF]);
    expect(await Appointment.countDocuments({ type: AppointmentType.OCULAR })).toBe(1);
  });

  // User decision 2026-11-27: a consultation closed early (Completed / Customer Declined) frees its staff's time.
  it('blocks the ocular visit while its busy time overlaps an active appointment; a consultation completed early frees it', async () => {
    const { consultationId, reportId } = await completeConsultation();
    const projectId = await createProjectWithContract(consultationId, reportId);
    const otherCustomer = await createUser('customer02@example.test', [Role.CUSTOMER]);
    // Same sales staff on Nov 16: an active 9:00 consultation and an active 13:00 one.
    await Appointment.create({
      customerId: otherCustomer._id, type: AppointmentType.OFFICE, date: '2026-11-16', slotCode: '09:00',
      status: AppointmentStatus.CONFIRMED, salesStaffId: salesId, bookedBy: otherCustomer._id,
    });
    const afternoon = await Appointment.create({
      customerId: otherCustomer._id, type: AppointmentType.OFFICE, date: '2026-11-16', slotCode: '13:00',
      status: AppointmentStatus.CONFIRMED, salesStaffId: salesId, bookedBy: otherCustomer._id,
    });

    // The site is 5 km / 18 min away: the staff is busy from 15 min prep + 30 (rounded drive) + 60 min
    // (traffic) before the visit until 1.5 hr + 90 min after it starts. The active 9:00 consultation blocks 9:00 and 10:00.
    for (const slotCode of ['09:00', '10:00']) {
      await expect(projects.scheduleProjectOcular(projectId, { date: '2026-11-16', slotCode, ...SITE } as never, salesId, [Role.SALES_STAFF]))
        .rejects.toThrow(/at this time|keeps (them away|the staff busy)|No sales staff is free/);
    }
    // 13:00 (busy 11:15 AM–4:00 PM) runs into the active 13:00 consultation.
    await expect(projects.scheduleProjectOcular(projectId, { date: '2026-11-16', slotCode: '13:00', ...SITE } as never, salesId, [Role.SALES_STAFF]))
      .rejects.toThrow(/at this time|keeps (them away|the staff busy)|No sales staff is free/);
    expect(await Appointment.countDocuments({ type: AppointmentType.OCULAR })).toBe(0);

    // That consultation is closed early (Customer Declined, although "now" is Nov 10): its time is
    // free again and the 13:00 ocular visit fits around the 9:00 one.
    await Appointment.updateOne({ _id: afternoon._id }, { $set: { status: AppointmentStatus.COMPLETED, attendanceStatus: 'customer_declined' } });
    await projects.scheduleProjectOcular(projectId, { date: '2026-11-16', slotCode: '13:00', ...SITE } as never, salesId, [Role.SALES_STAFF]);
    expect(await Appointment.countDocuments({ type: AppointmentType.OCULAR })).toBe(1);
  });

  it('refuses an ocular visit whose travel time runs into a consultation, and allows the next free day', async () => {
    const { consultationId, reportId } = await completeConsultation();
    const projectId = await createProjectWithContract(consultationId, reportId);
    const otherCustomer = await createUser('customer02@example.test', [Role.CUSTOMER]);
    await Appointment.create({
      customerId: otherCustomer._id, type: AppointmentType.OFFICE, date: '2026-11-16', slotCode: '09:00',
      status: AppointmentStatus.CONFIRMED, salesStaffId: salesId, bookedBy: otherCustomer._id,
    });

    // 9:00 booked → a 10:00 ocular visit the same day is refused: the staff would leave at 8:30.
    await expect(projects.scheduleProjectOcular(projectId, { date: '2026-11-16', slotCode: '10:00', ...SITE } as never, salesId, [Role.SALES_STAFF]))
      .rejects.toThrow(/keeps (them away|the staff busy)/);
    await projects.scheduleProjectOcular(projectId, { date: '2026-11-17', slotCode: '10:00', ...SITE } as never, salesId, [Role.SALES_STAFF]);
    expect(await Appointment.countDocuments({ type: AppointmentType.OCULAR, date: '2026-11-17', slotCode: '10:00' })).toBe(1);
  });

  /**
   * Schedules the ocular, travels, fills and submits the ocular report. The project's own sales
   * staff schedules it (always taking it themselves); with ocularStaffId an appointment agent then
   * hands the visit to another sales staff member, who takes the visit and the report.
   */
  async function runOcularVisit(projectId: string, options: { qaSameDay?: boolean; ocularStaffId?: string } = {}) {
    const visitStaffId = options.ocularStaffId || salesId;
    await projects.scheduleProjectOcular(projectId, {
      date: '2026-11-16', slotCode: '09:00', ...SITE,
    } as never, salesId, [Role.SALES_STAFF]);
    const ocularId = String((await Project.findById(projectId).lean())!.ocularAppointmentId);
    if (options.ocularStaffId) {
      const agentId = String((await createUser(`agent-${Date.now()}@example.test`, [Role.APPOINTMENT_AGENT]))._id);
      await appointments.reassignAppointmentSales(ocularId, { salesStaffId: options.ocularStaffId, reason: 'Project staff unavailable' }, agentId, [Role.APPOINTMENT_AGENT]);
    }
    // What the old rules allowed in QA: the ocular on Nov 13, 9 AM, the consultation's own date and time.
    if (options.qaSameDay) await Appointment.updateOne({ _id: ocularId }, { $set: { date: '2026-11-13', slotCode: '09:00' } });

    // Sales staff travels to the site (day check is bypassed while APPOINTMENT_DAY_CHECK_BYPASSED is on).
    for (const status of [AppointmentStatus.ON_THE_WAY, AppointmentStatus.ARRIVED_AT_SITE] as const) {
      await appointments.updateVisitStatus(ocularId, status, visitStaffId);
    }

    // Sales staff opens the ocular report(s), fills each one, and submits.
    const ocularReports = await visitReports.getByAppointment(ocularId);
    for (const ocularReport of ocularReports) {
      await visitReports.updateReport(String(ocularReport._id), {
        visitType: 'ocular',
        measurements: { length: 430, height: 110 },
        materials: 'SS316',
        finishes: 'Brushed',
        notes: 'Measured on site.',
        actualVisitDateTime: '2026-11-16T01:30:00.000Z',
        lineItems: [{ label: 'Balcony railing', quantity: 1, length: 430, width: 5, height: 110, thickness: 0.15, area: 4.73, notes: 'One run' }],
        siteConditions: {
          environment: 'outdoor', floorType: 'Concrete', wallMaterial: 'Concrete',
          accessNotes: 'Stairs only', obstaclesOrConstraints: 'None',
        },
        photoKeys: ['visit-reports/site-photo-1.jpg'],
        selectedDesignTemplateId: ocularReport.selectedDesignTemplateId || undefined,
        selectedDesignTemplateName: ocularReport.selectedDesignTemplateName || undefined,
        selectedDesignTemplateImageUrl: ocularReport.selectedDesignTemplateImageUrl || undefined,
      } as never, visitStaffId);
    }
    for (const ocularReport of ocularReports) {
      const current = await VisitReport.findById(ocularReport._id).lean();
      if (current?.status === 'draft') await visitReports.submitReport(String(ocularReport._id), visitStaffId);
    }
    return ocularReports.length;
  }

  it('hands only the ocular visit to another sales staff member; the project keeps its own staff', async () => {
    const otherSalesId = String((await createUser('salesstaff02@example.test', [Role.SALES_STAFF]))._id);
    const unrelatedSalesId = String((await createUser('salesstaff03@example.test', [Role.SALES_STAFF]))._id);
    const { consultationId, reportId } = await completeConsultation();
    const projectId = await createProjectWithContract(consultationId, reportId);

    await runOcularVisit(projectId, { ocularStaffId: otherSalesId });

    const project = await Project.findById(projectId).lean();
    const ocularId = String(project!.ocularAppointmentId);
    const ocular = await Appointment.findById(ocularId).lean();
    // The visit and its report belong to the chosen staff; the project never changed hands.
    expect(String(ocular!.salesStaffId)).toBe(otherSalesId);
    expect(ocular!.travelDurationMinutes).toBe(18);
    expect(String(project!.salesStaffId)).toBe(salesId);
    expect(String((await VisitReport.findById(reportId).lean())!.salesStaffId)).toBe(otherSalesId);
    // Submitting the ocular report still sends the project for review.
    expect(project!.status).toBe(ProjectStatus.SUBMITTED);

    // The project's own staff can open the visit; a sales staff member with no link to it cannot.
    await expect(appointments.getAppointmentById(ocularId, salesId, [Role.SALES_STAFF]))
      .resolves.toMatchObject({ linkedProject: { _id: projectId } });
    // The visit page gets its prep / leave / back times from the server (Travel Time S2):
    // 18 min → 30 min drive, 5 km → 1 hr traffic each way, 15 min prep.
    const detail = await appointments.getAppointmentById(ocularId, otherSalesId, [Role.SALES_STAFF]);
    expect(detail.ocularSchedule).toMatchObject({
      travelMinutes: 18, roundedTravelMinutes: 30, travelLabel: '30 min', trafficMinutes: 60, prepMinutes: 15, siteMinutes: 90,
    });
    await expect(appointments.getAppointmentById(ocularId, unrelatedSalesId, [Role.SALES_STAFF]))
      .rejects.toThrow('no longer assigned');

    // The visit page shows the project's measurements to the staff taking the visit (QA 11/20).
    const asOcularStaff = await appointments.getAppointmentById(ocularId, otherSalesId, [Role.SALES_STAFF]);
    expect(asOcularStaff.linkedProject.items).toHaveLength(1);
    expect(asOcularStaff.linkedProject.items[0].lineItems[0]).toMatchObject({ label: 'Balcony railing' });

    // The activity history opens for the project's own staff too (it showed "Unable to load"), not for others.
    await expect(appointments.getAppointmentHistory(ocularId, salesId, [Role.SALES_STAFF])).resolves.toBeInstanceOf(Array);
    await expect(appointments.getAppointmentHistory(ocularId, otherSalesId, [Role.SALES_STAFF])).resolves.toBeInstanceOf(Array);
    await expect(appointments.getAppointmentHistory(ocularId, unrelatedSalesId, [Role.SALES_STAFF]))
      .rejects.toThrow('no longer assigned');

    // It is listed on the ocular staff's Appointments page and stays off the project owner's.
    const listedIds = async (staffId: string) => (
      await appointments.listAppointments({ excludeProjectOculars: 'true' }, staffId, [Role.SALES_STAFF])
    ).items.map((item: { _id: unknown }) => String(item._id));
    expect(await listedIds(otherSalesId)).toContain(ocularId);
    expect(await listedIds(salesId)).not.toContain(ocularId);
  });

  it('refuses another ocular staff, and the project staff when they already have an appointment at that time', async () => {
    const otherSalesId = String((await createUser('salesstaff02@example.test', [Role.SALES_STAFF]))._id);
    const otherCustomer = await createUser('customer02@example.test', [Role.CUSTOMER]);
    const { consultationId, reportId } = await completeConsultation();
    const projectId = await createProjectWithContract(consultationId, reportId);

    // Only an appointment agent can hand the visit to someone else (after it is scheduled).
    await expect(projects.scheduleProjectOcular(projectId, {
      date: '2026-11-16', slotCode: '09:00', ...SITE, salesStaffId: otherSalesId,
    } as never, salesId, [Role.SALES_STAFF])).rejects.toThrow('appointment agent can reassign');

    await Appointment.create({
      customerId: otherCustomer._id, type: AppointmentType.OFFICE, date: '2026-11-16', slotCode: '09:00',
      status: AppointmentStatus.CONFIRMED, salesStaffId: salesId, bookedBy: otherCustomer._id,
    });
    await expect(projects.scheduleProjectOcular(projectId, {
      date: '2026-11-16', slotCode: '09:00', ...SITE,
    } as never, salesId, [Role.SALES_STAFF])).rejects.toThrow('Already has an appointment at this time');
    expect(await Appointment.countDocuments({ type: AppointmentType.OCULAR })).toBe(0);
  });

  it('keeps one item when sales re-classifies the report item on Create Project (Railings → Custom name)', async () => {
    // QA data: no booked design; on Create Project the item was changed to Custom "Stainless Steel Balcony Railings".
    const { consultationId, reportId } = await completeConsultation({
      selectedDesignTemplates: [], selectedDesignTemplateId: undefined, selectedDesignTemplateName: undefined, selectedDesignTemplateImageUrl: undefined,
    });
    const projectId = await createProjectWithContract(consultationId, reportId, {
      serviceType: 'custom', serviceTypeCustom: 'Stainless Steel Balcony Railings', serviceTypes: ['custom'],
      selectedDesignTemplateId: undefined, selectedDesignTemplateName: undefined, selectedDesignTemplateImageUrl: undefined,
    });
    // Same ocular date and time as the consultation, as the old rules allowed in QA.
    const reportCount = await runOcularVisit(projectId, { qaSameDay: true });

    expect(reportCount).toBe(1);
    expect((await Project.findById(projectId).lean())?.status).toBe(ProjectStatus.SUBMITTED);
    const project = await projects.getProjectById(projectId, salesId, [Role.SALES_STAFF]);
    expect(project.items.map((item: { title: string }) => item.title)).toEqual(['Stainless Steel Balcony Railings']);
    await expect(projects.getProjectById(projectId, engineerId, [Role.ENGINEER])).resolves.toMatchObject({ status: ProjectStatus.SUBMITTED });

    const report = await VisitReport.findById(reportId).lean();
    expect(report?.serviceType).toBe('custom');
    expect(report?.consultationSnapshot).toMatchObject({ serviceType: 'railings', consultationOutcome: 'no_ocular' });
  });

  it('loads the project For Review for sales staff and engineer after the ocular report, with one railing item', async () => {
    const { consultationId, reportId } = await completeConsultation();
    const projectId = await createProjectWithContract(consultationId, reportId);
    await runOcularVisit(projectId);

    expect((await Project.findById(projectId).lean())?.status).toBe(ProjectStatus.SUBMITTED);

    const asSales = await projects.getProjectById(projectId, salesId, [Role.SALES_STAFF]);
    const asEngineer = await projects.getProjectById(projectId, engineerId, [Role.ENGINEER]);
    expect(asSales.status).toBe(ProjectStatus.SUBMITTED);
    expect(asEngineer.status).toBe(ProjectStatus.SUBMITTED);

    const items = await ProjectItem.find({ projectId }).lean();
    expect(items.map((item) => item.title)).toHaveLength(1);

    // Same report id moved on to the ocular visit, but the consultation answers are kept.
    const promoted = await VisitReport.findById(reportId).lean();
    expect(promoted?.visitType).toBe('ocular');
    expect(promoted?.consultationSnapshot).toMatchObject({
      consultationOutcome: 'no_ocular',
      noOcularReason: 'Ocular visit decision moved to project creation.',
      status: 'submitted',
    });
    expect(String(promoted?.consultationSnapshot?.appointmentId)).toBe(consultationId);

    // The engineering step can start.
    await projects.assignEngineers(projectId, { engineerIds: [engineerId] } as never, adminId);
    expect((await projects.getProjectById(projectId, engineerId, [Role.ENGINEER])).engineerIds).toHaveLength(1);
  });

  it('shows the customer their project before the signed contract is uploaded (user decision 2026-11-26)', async () => {
    const { consultationId, reportId } = await completeConsultation();
    const projectId = await createProjectWithContract(consultationId, reportId);
    await runOcularVisit(projectId);
    // Like a project made from an ocular visit booked on the consultation report: For Review, no contract yet.
    await Project.updateOne({ _id: projectId }, { $set: { contractStatus: 'missing' }, $unset: { contractFileKey: 1 } });

    const listed = await projects.listProjects({}, customerId, [Role.CUSTOMER]);
    expect(listed.items.map((project: { _id: unknown }) => String(project._id))).toContain(projectId);
    await expect(projects.getProjectById(projectId, customerId, [Role.CUSTOMER]))
      .resolves.toMatchObject({ status: ProjectStatus.SUBMITTED, contractStatus: 'missing' });
  });

  it('refuses to create a project without a signed contract', async () => {
    const { consultationId, reportId } = await completeConsultation();
    await expect(createProjectWithContract(consultationId, reportId, { contractFileKey: undefined }))
      .rejects.toThrow('Upload the signed contract to create the project');
    expect(await Project.countDocuments({})).toBe(0);
  });

  it('records when each visit report was submitted, through the ocular visit and an engineer return', async () => {
    const consultationSubmittedAt = new Date('2026-11-10T02:00:00Z');
    const { consultationId, reportId } = await completeConsultation();
    expect((await VisitReport.findById(reportId).lean())?.submittedAt).toEqual(consultationSubmittedAt);

    const projectId = await createProjectWithContract(consultationId, reportId);
    // Scheduling the ocular turns the same report into a new ocular draft: no submission yet.
    await projects.scheduleProjectOcular(projectId, { date: '2026-11-16', slotCode: '09:00', ...SITE } as never, salesId, [Role.SALES_STAFF]);
    const draft = await VisitReport.findById(reportId).lean();
    expect(draft?.status).toBe('draft');
    expect(draft?.submittedAt).toBeUndefined();
    expect(draft?.consultationSnapshot?.submittedAt).toEqual(consultationSubmittedAt);

    // The ocular report is submitted days later; that time is what the list shows.
    const ocularSubmittedAt = new Date('2026-11-16T03:00:00Z');
    vi.setSystemTime(ocularSubmittedAt);
    const ocularId = String((await Project.findById(projectId).lean())!.ocularAppointmentId);
    for (const status of [AppointmentStatus.ON_THE_WAY, AppointmentStatus.ARRIVED_AT_SITE] as const) {
      await appointments.updateVisitStatus(ocularId, status, salesId);
    }
    await visitReports.updateReport(reportId, {
      visitType: 'ocular',
      measurements: { length: 430, height: 110 },
      materials: 'SS316',
      finishes: 'Brushed',
      notes: 'Measured on site.',
      actualVisitDateTime: '2026-11-16T01:30:00.000Z',
      lineItems: [{ label: 'Balcony railing', quantity: 1, length: 430, width: 5, height: 110, thickness: 0.15, area: 4.73, notes: 'One run' }],
      siteConditions: { environment: 'outdoor', floorType: 'Concrete', wallMaterial: 'Concrete', accessNotes: 'Stairs only', obstaclesOrConstraints: 'None' },
      photoKeys: ['visit-reports/site-photo-1.jpg'],
    } as never, salesId);
    await visitReports.submitReport(reportId, salesId);
    expect((await VisitReport.findById(reportId).lean())?.submittedAt).toEqual(ocularSubmittedAt);

    // The project page receives the report's appointment status (completed visit → shows Completed).
    const asEngineer = await projects.getProjectById(projectId, engineerId, [Role.ENGINEER]);
    const item = asEngineer.items[0] as { ocularVisitReportId?: { appointmentId?: { status?: string } } };
    expect(item.ocularVisitReportId?.appointmentId?.status).toBe(AppointmentStatus.COMPLETED);

    // An engineer return keeps the last submission time.
    vi.setSystemTime(new Date('2026-11-17T03:00:00Z'));
    await visitReports.returnReport(reportId, { reason: 'Add the stair landing width.' } as never, engineerId);
    const returned = await VisitReport.findById(reportId).lean();
    expect(returned?.status).toBe('returned');
    expect(returned?.submittedAt).toEqual(ocularSubmittedAt);
    vi.setSystemTime(new Date('2026-11-10T02:00:00Z'));
  });
});
