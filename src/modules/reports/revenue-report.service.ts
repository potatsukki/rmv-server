import { Appointment, AuditLog, Payment, User } from '../../models/index.js';
import { AppointmentType, AuditAction, PaymentStageStatus, Role } from '../../utils/constants.js';
import {
  classifyPaymentType, findTransactionPayments, fullName, idOf, legacyOcularToRow, loadStageLabels, paymentToRow,
} from '../payments/transactions.service.js';
import {
  MAX_REPORTABLE_PAYMENT_AMOUNT, buildRevenueReport, manilaDay, manilaRangeBounds,
  type RevenueGroupBy, type RevenueInterval, type RevenueReport, type RevenueRow,
} from './revenue-report.js';

/**
 * Revenue Report data (Admin + Cashier, 2026-12-04). Revenue = money received:
 * - every verified Payment (project stages, Shop Drawing, revision and ocular fees, on-site cash),
 *   dated when it was verified/received;
 * - ocular fees marked paid only on their appointment (QR Ph verified in Ocular Fees, cash on older
 *   bookings), dated by their PAYMENT_VERIFIED audit entry (else the booking date), unless a verified
 *   Payment already counts that booking.
 * Pending, rejected and unpaid payments are never revenue; a CashCollection is the same money as its
 * verified Payment, so it is not counted again.
 */

const toIso = (value: unknown) => new Date(value as string | Date).toISOString();

function paymentRevenueRow(payment: any, stageLabels: Map<string, string>): RevenueRow {
  const row = paymentToRow(payment, stageLabels);
  return {
    id: row._id,
    source: 'payment',
    receivedAt: toIso(payment.verifiedAt),
    day: manilaDay(payment.verifiedAt),
    receiptNumber: row.receiptNumber,
    customerName: row.customerName,
    projectId: row.projectId,
    projectNumber: row.projectNumber,
    appointmentId: row.appointmentId,
    appointmentNumber: row.appointmentNumber,
    type: row.type,
    description: row.description,
    method: row.method,
    amount: row.amount,
  };
}

async function loadVerifiedPaymentRows(dateFrom: string, dateTo: string): Promise<RevenueRow[]> {
  const payments = await findTransactionPayments({
    status: PaymentStageStatus.VERIFIED,
    verifiedAt: manilaRangeBounds(dateFrom, dateTo),
    amountPaid: { $lte: MAX_REPORTABLE_PAYMENT_AMOUNT },
  }) as any[];
  const stageProjectIds = [...new Set(payments
    .filter((payment) => classifyPaymentType(payment) === 'project_payment')
    .map((payment) => idOf(payment.projectId))
    .filter((id): id is string => Boolean(id)))];
  const stageLabels = await loadStageLabels(stageProjectIds);
  return payments.map((payment) => paymentRevenueRow(payment, stageLabels));
}

/** Ocular fees paid only on the appointment, with no verified Payment for that booking. */
async function loadAppointmentOcularRows(dateFrom: string, dateTo: string): Promise<RevenueRow[]> {
  const range = manilaRangeBounds(dateFrom, dateTo);
  // A fee is verified after its booking is made and before (or at) its last save, so these bounds
  // only skip appointments that cannot fall inside the range.
  const appointments = await Appointment.find({
    type: AppointmentType.OCULAR,
    ocularFeePaid: true,
    ocularFee: { $gt: 0, $lte: MAX_REPORTABLE_PAYMENT_AMOUNT },
    createdAt: { $lte: range.$lte },
    updatedAt: { $gte: range.$gte },
  })
    .select('appointmentNumber customerId serviceTypes ocularFee ocularFeePaid ocularFeeStatus ocularFeePaymentMethod createdAt')
    .populate('customerId', 'firstName lastName')
    .lean() as any[];
  if (!appointments.length) return [];

  const ids = appointments.map((appointment) => appointment._id);
  const [bookingsWithVerifiedPayment, audits] = await Promise.all([
    Payment.distinct('bookingId', { bookingId: { $in: ids }, status: PaymentStageStatus.VERIFIED }),
    AuditLog.find({ action: AuditAction.PAYMENT_VERIFIED, targetType: 'appointment', targetId: { $in: ids } })
      .select('targetId createdAt')
      .sort({ createdAt: 1 })
      .lean() as Promise<any[]>,
  ]);
  const countedByPayment = new Set(bookingsWithVerifiedPayment.map(String));
  const verifiedAt = new Map<string, Date>();
  for (const audit of audits) {
    const key = String(audit.targetId);
    if (!verifiedAt.has(key)) verifiedAt.set(key, audit.createdAt);
  }

  const rows: RevenueRow[] = [];
  for (const appointment of appointments) {
    const id = String(appointment._id);
    if (countedByPayment.has(id)) continue;
    const receivedAt = verifiedAt.get(id) ?? appointment.createdAt;
    if (receivedAt < range.$gte || receivedAt > range.$lte) continue;
    const row = legacyOcularToRow(appointment);
    rows.push({
      id: row._id,
      source: 'appointment',
      receivedAt: toIso(receivedAt),
      day: manilaDay(receivedAt),
      customerName: row.customerName,
      appointmentId: row.appointmentId,
      appointmentNumber: row.appointmentNumber,
      type: row.type,
      description: row.description,
      method: row.method,
      amount: row.amount,
    });
  }
  return rows;
}

export async function loadRevenueRows(dateFrom: string, dateTo: string): Promise<RevenueRow[]> {
  const [payments, oculars] = await Promise.all([
    loadVerifiedPaymentRows(dateFrom, dateTo),
    loadAppointmentOcularRows(dateFrom, dateTo),
  ]);
  return [...payments, ...oculars];
}

export async function getRevenueReport(
  query: { dateFrom: string; dateTo: string; groupBy: RevenueGroupBy; interval?: RevenueInterval },
  today?: string,
  now = new Date(),
): Promise<RevenueReport> {
  // One moment for the cutoff and "today", so the rows, totals and labels agree (2026-12-08).
  return buildRevenueReport(await loadRevenueRows(query.dateFrom, query.dateTo), query, undefined, { today: today ?? manilaDay(now), now });
}

export interface RevenueReportAuthor {
  name: string;
  role: string;
}

export async function describeReportAuthor(userId?: string, roles: readonly string[] = []): Promise<RevenueReportAuthor> {
  const user = userId ? await User.findById(userId).select('firstName lastName').lean() : null;
  const name = fullName(user) || 'RMV staff';
  const role = roles.includes(Role.ADMIN) ? 'Admin' : roles.includes(Role.CASHIER) ? 'Cashier' : '';
  return { name, role };
}
