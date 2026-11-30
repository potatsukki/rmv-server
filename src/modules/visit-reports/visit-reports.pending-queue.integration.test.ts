/**
 * Sales Staff "My Pending Reports" (QA 2026-11-30: the dashboard said 14, the page it opened listed 9)
 * against a REAL, throwaway MongoDB database. The dashboard count and the pending list must use the
 * same rules: own draft/returned reports, consultation + ocular, one row per appointment, visits
 * closed without a report and stale ocular appointments left out, groups paginated on the server.
 *
 * Skipped unless RMV_MONGO_TEST_URI points at a local database, e.g.
 *   RMV_MONGO_TEST_URI=mongodb://127.0.0.1:27017/rmv_repro_pending npx vitest run visit-reports.pending-queue
 * The database named in the URI is dropped before and after the run. Never point it at real data.
 */
import mongoose, { Types } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { Appointment, User, VisitReport } from '../../models/index.js';
import { getDashboardSummary } from '../reports/reports.service.js';
import * as visitReports from './visit-reports.service.js';

const MONGO_URI = process.env.RMV_MONGO_TEST_URI;

type PendingList = Awaited<ReturnType<typeof visitReports.listPendingReportGroupsForSalesStaff>>;

describe.runIf(Boolean(MONGO_URI))('Sales Staff pending reports on a real database', () => {
  const salesId = new Types.ObjectId();
  const otherSalesId = new Types.ObjectId();
  const bulkSalesId = new Types.ObjectId();
  const consultation: Types.ObjectId[] = [];
  const ocular: Types.ObjectId[] = [];
  const excluded: Record<string, Types.ObjectId> = {};
  let multiServiceAppointment: Types.ObjectId;
  let returnedAppointment: Types.ObjectId;
  let submitTarget: Types.ObjectId;
  let testDatabaseInitialized = false;

  beforeAll(async () => {
    await mongoose.connect(MONGO_URI!);
    if (!mongoose.connection.name.includes('repro') && !mongoose.connection.name.includes('test')) {
      throw new Error(`Refusing to use database "${mongoose.connection.name}": its name must contain "repro" or "test".`);
    }
    await mongoose.connection.dropDatabase();
    testDatabaseInitialized = true;

    const users: Record<string, unknown>[] = [];
    const appointments: Record<string, unknown>[] = [];
    const reports: Record<string, unknown>[] = [];
    let minute = 0;
    const at = () => new Date(Date.UTC(2026, 10, 20, 0, minute++));

    const customer = (lastName: string) => {
      const _id = new Types.ObjectId();
      users.push({ _id, email: `${lastName.toLowerCase()}@example.test`, firstName: 'Cust', lastName, roles: ['customer'], isActive: true });
      return _id;
    };
    const appointment = (customerId: Types.ObjectId, extra: Record<string, unknown> = {}) => {
      const _id = new Types.ObjectId();
      appointments.push({
        _id, customerId, salesStaffId: salesId, type: 'office', date: '2026-11-27', slotCode: '09:00',
        status: 'confirmed', attendanceStatus: 'scheduled', serviceTypes: ['railings'], createdAt: at(), updatedAt: at(), ...extra,
      });
      return _id;
    };
    const report = (appointmentId: Types.ObjectId, customerId: Types.ObjectId, extra: Record<string, unknown> = {}) => {
      const _id = new Types.ObjectId();
      reports.push({
        _id, appointmentId, customerId, salesStaffId: salesId, status: 'draft', visitType: 'consultation',
        serviceType: 'railings', createdAt: at(), updatedAt: at(), ...extra,
      });
      return _id;
    };

    // 9 consultation visits with pending work.
    for (let i = 0; i < 9; i += 1) {
      const customerId = customer(`Consult${i}`);
      const id = appointment(customerId);
      consultation.push(id);
      report(id, customerId, i === 1 ? { status: 'returned' } : {});
      if (i === 0) {
        // Three services on one visit: still one group.
        report(id, customerId, { serviceType: 'grills' });
        report(id, customerId, { serviceType: 'staircase' });
        multiServiceAppointment = id;
      }
      if (i === 1) returnedAppointment = id;
      if (i === 2) submitTarget = id;
    }
    // 5 ocular visits with pending work (each its own customer, so none is a stale duplicate).
    for (let i = 0; i < 5; i += 1) {
      const customerId = customer(`Ocular${i}`);
      const id = appointment(customerId, { type: 'ocular' });
      ocular.push(id);
      report(id, customerId, { visitType: 'ocular' });
    }

    // Not pending: submitted, completed, visits closed without a report, another staff's draft.
    const closedCustomer = customer('Closed');
    excluded.submitted = appointment(closedCustomer);
    report(excluded.submitted, closedCustomer, { status: 'submitted' });
    excluded.completed = appointment(closedCustomer, { status: 'completed', attendanceStatus: 'completed' });
    report(excluded.completed, closedCustomer, { status: 'completed' });
    excluded.cancelled = appointment(closedCustomer, { status: 'cancelled' });
    report(excluded.cancelled, closedCustomer);
    excluded.noShow = appointment(closedCustomer, { status: 'completed', attendanceStatus: 'no_show' });
    report(excluded.noShow, closedCustomer);
    excluded.ocularNoShow = appointment(closedCustomer, { type: 'ocular', status: 'no_show' });
    report(excluded.ocularNoShow, closedCustomer, { visitType: 'ocular' });
    excluded.declined = appointment(closedCustomer, { status: 'completed', attendanceStatus: 'customer_declined' });
    report(excluded.declined, closedCustomer);
    excluded.rescheduled = appointment(closedCustomer, { attendanceStatus: 'rescheduled' });
    report(excluded.rescheduled, closedCustomer, { status: 'returned' });
    // An older active ocular appointment for the same customer + services as Ocular0 is stale.
    const ocular0 = appointments.find((item) => item._id === ocular[0])!;
    excluded.staleOcular = appointment(ocular0.customerId as Types.ObjectId, {
      type: 'ocular', createdAt: new Date(Date.UTC(2026, 9, 1)), updatedAt: new Date(Date.UTC(2026, 9, 1)),
    });
    report(excluded.staleOcular, ocular0.customerId as Types.ObjectId, { visitType: 'ocular' });
    const otherCustomer = customer('Other');
    excluded.otherStaff = appointment(otherCustomer, { salesStaffId: otherSalesId });
    report(excluded.otherStaff, otherCustomer, { salesStaffId: otherSalesId });

    // Another staff with 120 raw pending reports on 60 visits (2 services each).
    const bulkCustomer = customer('Bulk');
    for (let i = 0; i < 60; i += 1) {
      const id = appointment(bulkCustomer, { salesStaffId: bulkSalesId, serviceTypes: ['railings', 'grills'] });
      report(id, bulkCustomer, { salesStaffId: bulkSalesId });
      report(id, bulkCustomer, { salesStaffId: bulkSalesId, serviceType: 'grills' });
    }

    await User.collection.insertMany(users);
    await Appointment.collection.insertMany(appointments);
    await VisitReport.collection.insertMany(reports);
  }, 60_000);

  afterAll(async () => {
    if (mongoose.connection.readyState !== 1) return;
    try {
      if (testDatabaseInitialized) await mongoose.connection.dropDatabase();
    } finally {
      await mongoose.disconnect();
    }
  });

  /** Every group on every page, walking the pages like the web list does. */
  async function allPages(staffId: Types.ObjectId, query: { visitType?: string; limit?: string } = {}) {
    const pages: PendingList[] = [];
    for (let page = 1; page <= 50; page += 1) {
      const result = await visitReports.listPendingReportGroupsForSalesStaff(String(staffId), { ...query, page: String(page) });
      pages.push(result);
      if (!result.hasMore) break;
    }
    return { pages, groups: pages.flatMap((result) => result.items) };
  }
  const idsOf = (groups: PendingList['items']) => groups.map((group) => String(group.appointmentId));
  const pendingCount = async (staffId: Types.ObjectId) =>
    (await getDashboardSummary(String(staffId), ['sales_staff'])).pendingVisitReports;

  it('9 consultation + 5 ocular pending visits: the dashboard says 14 and the list shows all 14', async () => {
    expect(await pendingCount(salesId)).toBe(14);
    const { pages, groups } = await allPages(salesId, { limit: '5' });
    expect(pages[0]!.total).toBe(14);
    expect(pages[0]!.counts).toEqual({ all: 14, consultation: 9, ocular: 5 });
    expect(pages).toHaveLength(3);
    const ids = idsOf(groups);
    expect(new Set(ids).size).toBe(14);
    expect(ids.sort()).toEqual([...consultation, ...ocular].map(String).sort());
  });

  it('filters by visit type with a matching total', async () => {
    const consultationOnly = await allPages(salesId, { visitType: 'consultation' });
    expect(consultationOnly.pages[0]!.total).toBe(9);
    expect(idsOf(consultationOnly.groups).sort()).toEqual(consultation.map(String).sort());
    const ocularOnly = await allPages(salesId, { visitType: 'ocular' });
    expect(ocularOnly.pages[0]!.total).toBe(5);
    expect(idsOf(ocularOnly.groups).sort()).toEqual(ocular.map(String).sort());
    expect(ocularOnly.groups.every((group) => group.visitTypes.includes('ocular'))).toBe(true);
  });

  it('includes returned reports and keeps several services in one group with every item', async () => {
    const { groups } = await allPages(salesId);
    const returned = groups.find((group) => String(group.appointmentId) === String(returnedAppointment))!;
    expect(returned.status).toBe('returned');
    const multi = groups.find((group) => String(group.appointmentId) === String(multiServiceAppointment))!;
    expect(multi.reports).toHaveLength(3);
    expect(multi.reports.map((item) => item.serviceType).sort()).toEqual(['grills', 'railings', 'staircase']);
    // Populated like the other lists, so the page shows customer and visit date.
    expect(multi.reports[0]!.customerId).toMatchObject({ lastName: 'Consult0' });
    expect(multi.reports[0]!.appointmentId).toMatchObject({ date: '2026-11-27', slotCode: '09:00' });
  });

  it('leaves out submitted/completed reports, closed visits, stale ocular and other staff', async () => {
    const ids = idsOf((await allPages(salesId)).groups);
    for (const [, appointmentId] of Object.entries(excluded)) {
      expect(ids).not.toContain(String(appointmentId));
    }
    const other = await allPages(otherSalesId);
    expect(idsOf(other.groups)).toEqual([String(excluded.otherStaff)]);
    expect(await pendingCount(otherSalesId)).toBe(1);
  });

  it('more than 100 raw reports: every visit stays reachable, none split across pages', async () => {
    expect(await pendingCount(bulkSalesId)).toBe(60);
    const { pages, groups } = await allPages(bulkSalesId, { limit: '20' });
    expect(pages).toHaveLength(3);
    expect(pages.every((page) => page.total === 60)).toBe(true);
    expect(new Set(idsOf(groups)).size).toBe(60);
    expect(groups.every((group) => group.reports.length === 2)).toBe(true);
  });

  it('search finds a visit by customer name', async () => {
    const result = await visitReports.listPendingReportGroupsForSalesStaff(String(salesId), { search: 'ocular3' });
    expect(result.total).toBe(1);
    expect(String(result.items[0]!.appointmentId)).toBe(String(ocular[3]));
  });

  it('submit and return change the dashboard count and the list together', async () => {
    const report = await VisitReport.findOne({ appointmentId: submitTarget });
    // Submitting needs a complete report; the stored status change is what the counters read.
    await VisitReport.updateOne({ _id: report!._id }, { $set: { status: 'submitted' } });
    expect(await pendingCount(salesId)).toBe(13);
    const afterSubmit = await visitReports.listPendingReportGroupsForSalesStaff(String(salesId), {});
    expect(afterSubmit.total).toBe(13);
    expect(idsOf((await allPages(salesId)).groups)).not.toContain(String(submitTarget));

    await visitReports.returnReport(String(report!._id), { reason: 'Add the site photos' }, String(new Types.ObjectId()));
    expect(await pendingCount(salesId)).toBe(14);
    const back = (await allPages(salesId)).groups.find((group) => String(group.appointmentId) === String(submitTarget));
    expect(back?.status).toBe('returned');
  });
});
