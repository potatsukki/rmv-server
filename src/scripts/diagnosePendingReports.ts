/**
 * Read-only breakdown of one Sales Staff's Pending Reports (QA 2026-11-30: the dashboard said 14,
 * the Appointments → Visit Reports Draft list showed 9). Run it on the server:
 *
 *   npx tsx src/scripts/diagnosePendingReports.ts <sales staff email | user id>
 *
 * Prints:
 * - every pending visit (the dashboard count and My Pending Reports): customer, Consultation/Ocular,
 *   Draft/Returned, visit date, pending items and report ids;
 * - totals by visit type, and how many the old consultation-only Draft tab could show;
 * - draft/returned reports that are NOT counted, and why (visit closed without a report, stale
 *   ocular appointment, draft of a cancelled appointment, appointment missing).
 *
 * Only reads; it never writes to the database. (The app runs the ocular report repair before it
 * counts; this script does not, so a report the repair would move can show a small difference.)
 */
import mongoose, { Types } from 'mongoose';
import { connectDB } from '../config/database.js';
import { Appointment, User, VisitReport } from '../models/index.js';
import {
  pendingReportGroups,
  readSalesStaffReportFilter,
} from '../modules/visit-reports/visit-reports.service.js';
import { PENDING_VISIT_REPORT_STATUSES } from '../modules/visit-reports/visit-reports.list-policy.js';
import { AppointmentStatus } from '../utils/constants.js';

const CLOSED_ATTENDANCE = new Set(['no_show', 'customer_declined', 'rescheduled']);
const PAGE = 50;

const nameOf = (user?: { firstName?: string; lastName?: string } | null) =>
  user ? `${user.firstName ?? ''} ${user.lastName ?? ''}`.trim() || '(no name)' : '(unknown customer)';

async function findStaff(term: string) {
  const query = Types.ObjectId.isValid(term) ? { _id: term } : { email: term.toLowerCase() };
  return User.findOne(query).select('firstName lastName email roles').lean();
}

async function diagnosePendingReports(term: string) {
  await connectDB();
  const staff = await findStaff(term);
  if (!staff) {
    console.log(`No user matched "${term}". Use the Sales Staff's email or user id.`);
    return;
  }
  const staffId = String(staff._id);
  console.log(`\nPending Reports of ${nameOf(staff)} <${staff.email}> (${(staff.roles ?? []).join(', ')})\n`);

  const filter = await readSalesStaffReportFilter(staffId, 'pending');
  const rows = [];
  let counts = { all: 0, consultation: 0, ocular: 0 };
  for (let skip = 0; ; skip += PAGE) {
    const result = await pendingReportGroups(staffId, filter, { skip, limit: PAGE });
    counts = result.counts;
    rows.push(...result.rows);
    if (rows.length >= result.total || !result.rows.length) break;
  }

  const reportIds = rows.flatMap((row) => row.reportIds);
  const reports = await VisitReport.find({ _id: { $in: reportIds } })
    .select('appointmentId customerId status visitType serviceType serviceTypeCustom').lean();
  const appointments = await Appointment.find({ _id: { $in: rows.map((row) => row._id) } })
    .select('appointmentNumber date slotCode type status attendanceStatus').lean();
  const customers = await User.find({ _id: { $in: reports.map((report) => report.customerId) } })
    .select('firstName lastName').lean();
  const appointmentById = new Map(appointments.map((item) => [String(item._id), item]));
  const customerById = new Map(customers.map((item) => [String(item._id), item]));

  console.log(`COUNTED (dashboard Pending Reports = My Pending Reports): ${counts.all}`);
  console.log(`  Consultation: ${counts.consultation}   Ocular: ${counts.ocular}`
    + (counts.consultation + counts.ocular > counts.all ? '   (some visits have both types)' : ''));
  for (const row of rows) {
    const groupReports = reports.filter((report) => row.reportIds.some((id) => String(id) === String(report._id)));
    const appointment = appointmentById.get(String(row._id));
    const customer = customerById.get(String(groupReports[0]?.customerId));
    const status = row.statuses.includes('returned') ? 'Returned' : 'Draft';
    const types = row.visitTypes.map((type) => (type === 'ocular' ? 'Ocular' : 'Consultation')).join(' + ');
    const services = groupReports.map((report) => report.serviceTypeCustom || report.serviceType).join(', ');
    console.log(`  - ${nameOf(customer)} | ${types} | ${status} | ${appointment?.appointmentNumber ?? row._id} `
      + `${appointment?.date ?? '?'} ${appointment?.slotCode ?? ''} (${appointment?.status}/${appointment?.attendanceStatus ?? '-'}) `
      + `| ${groupReports.length} item(s): ${services} | reports ${row.reportIds.join(', ')}`);
  }
  console.log(`\nThe old link (Appointments → Visit Reports, Draft) lists consultation reports only: up to ${counts.consultation} of these.`);

  // Draft/returned reports of this staff that are not counted, grouped by visit, with the reason.
  const notCounted = await VisitReport.find({
    salesStaffId: staffId,
    status: { $in: [...PENDING_VISIT_REPORT_STATUSES] },
    _id: { $nin: reportIds },
  }).select('appointmentId status visitType serviceType').lean();
  const otherAppointments = await Appointment.find({ _id: { $in: notCounted.map((report) => report.appointmentId) } })
    .select('appointmentNumber date slotCode type status attendanceStatus').lean();
  const otherById = new Map(otherAppointments.map((item) => [String(item._id), item]));
  const staleIds = new Set(((filter.appointmentId as { $nin?: Types.ObjectId[] } | undefined)?.$nin ?? []).map(String));

  const byVisit = new Map<string, typeof notCounted>();
  for (const report of notCounted) {
    const key = String(report.appointmentId);
    byVisit.set(key, [...(byVisit.get(key) ?? []), report]);
  }
  console.log(`\nNOT COUNTED draft/returned visits: ${byVisit.size}`);
  for (const [appointmentId, visitReports] of byVisit) {
    const appointment = otherById.get(appointmentId);
    let reason = 'not counted';
    if (!appointment) reason = 'appointment missing';
    else if (staleIds.has(appointmentId)) reason = 'stale ocular appointment (a newer one exists for the same customer + items)';
    else if (appointment.status === AppointmentStatus.CANCELLED) reason = 'cancelled';
    else if (appointment.status === AppointmentStatus.NO_SHOW || CLOSED_ATTENDANCE.has(String(appointment.attendanceStatus)))
      reason = `closed without a report (${appointment.status}/${appointment.attendanceStatus})`;
    console.log(`  - ${appointment?.appointmentNumber ?? appointmentId} ${appointment?.date ?? ''} | `
      + `${visitReports.map((report) => `${report.visitType}/${report.status}/${report.serviceType}`).join(', ')} | ${reason}`);
  }
}

const term = process.argv[2]?.trim();
if (!term) {
  console.error('Usage: npx tsx src/scripts/diagnosePendingReports.ts <sales staff email | user id>');
  process.exit(1);
}

diagnosePendingReports(term)
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
