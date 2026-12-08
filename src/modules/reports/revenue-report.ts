import { formatInTimeZone } from 'date-fns-tz';
import { TRANSACTION_TYPES, type TransactionType } from '../payments/transactions.service.js';

/**
 * Revenue Report (Admin + Cashier, 2026-12-04): verified payments received from one day to another,
 * grouped by day, week, month or year in Manila time. Pure helpers only; the database part is in
 * revenue-report.service.ts.
 */

const TZ = 'Asia/Manila';

/** Larger amounts are test/garbage data, left out of every revenue figure. */
export const MAX_REPORTABLE_PAYMENT_AMOUNT = 999_999_999;

/** `hour` (2026-12-08): a one-day report by Manila hour (the Daily interval). */
export const REVENUE_GROUP_BY = ['hour', 'day', 'week', 'month', 'year'] as const;
export type RevenueGroupBy = (typeof REVENUE_GROUP_BY)[number];

/**
 * The web's Report Interval (2026-12-08). It changes no data except one rule: Weekly (Sunday to
 * Saturday, "Sun to Sat") lists every day so far, ₱0 days included; every other interval lists only
 * the hours/days/months that have payments.
 */
export const REVENUE_INTERVALS = ['day', 'week', 'month', 'year', 'custom'] as const;
export type RevenueInterval = (typeof REVENUE_INTERVALS)[number];
export const REVENUE_WEEK_LABEL = 'Sun to Sat';

/** Same cap as the Transaction History CSV export. Totals always count every payment. */
export const REVENUE_REPORT_ROW_LIMIT = 5000;
/** A range may cover at most about ten years. */
export const REVENUE_REPORT_MAX_DAYS = 3660;
/** Weekly only: up to this many days, days without payments are listed with P0. */
export const REVENUE_REPORT_ZERO_PERIOD_LIMIT = 62;

export interface RevenueRow {
  id: string;
  source: 'payment' | 'appointment';
  /** When the payment was verified/received (ISO). */
  receivedAt: string;
  /** That moment's Manila day, YYYY-MM-DD. */
  day: string;
  receiptNumber?: string;
  customerName: string;
  projectId?: string;
  projectNumber?: string;
  appointmentId?: string;
  appointmentNumber?: string;
  type: TransactionType;
  description: string;
  method?: string;
  amount: number;
}

export interface RevenueTotals {
  revenue: number;
  count: number;
  byType: Record<TransactionType, number>;
}

export interface RevenueMethodTotal {
  method: string;
  amount: number;
  count: number;
}

export interface RevenueGroup {
  key: string;
  label: string;
  /** The part of this day/week/month/year inside the report range. */
  dateFrom: string;
  dateTo: string;
  /** The current day/week/month/year, still running (it holds today and the report ends today). */
  toDate: boolean;
  totals: RevenueTotals;
  rows: RevenueRow[];
}

export interface RevenueReport {
  dateFrom: string;
  dateTo: string;
  groupBy: RevenueGroupBy;
  /** The Report Interval the web asked for, when it sent one. */
  interval?: RevenueInterval;
  /** Today in Manila when the report was made. */
  today: string;
  /** Payments up to this moment (ISO): now when the range ends today, else the end of dateTo in Manila. */
  cutoffAt: string;
  totals: RevenueTotals & { byMethod: RevenueMethodTotal[] };
  groups: RevenueGroup[];
  /** Rows listed in the groups (at most REVENUE_REPORT_ROW_LIMIT). */
  rowCount: number;
  rowLimitReached: boolean;
}

// ── Manila days ──

/** The Manila calendar day of a moment, YYYY-MM-DD. */
export function manilaDay(value: Date | string): string {
  return formatInTimeZone(new Date(value), TZ, 'yyyy-MM-dd');
}

/** From the first to the last millisecond of the Manila days, for a Mongo date filter. */
export function manilaRangeBounds(dateFrom: string, dateTo: string) {
  return {
    $gte: new Date(`${dateFrom}T00:00:00.000+08:00`),
    $lte: new Date(`${dateTo}T23:59:59.999+08:00`),
  };
}

function toUtcDate(day: string): Date {
  const [year, month, date] = day.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, date));
}

const toDay = (date: Date) => date.toISOString().slice(0, 10);

/** True for a real calendar day written as YYYY-MM-DD (rejects 2026-02-30). */
export function isCalendarDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = toUtcDate(value);
  return !Number.isNaN(date.getTime()) && toDay(date) === value;
}

export function addDays(day: string, days: number): string {
  const date = toUtcDate(day);
  date.setUTCDate(date.getUTCDate() + days);
  return toDay(date);
}

/** Whole days from one YYYY-MM-DD to another (0 for the same day). */
export function daysBetween(from: string, to: string): number {
  return Math.round((toUtcDate(to).getTime() - toUtcDate(from).getTime()) / 86_400_000);
}

/** The Monday of the Monday–Sunday week holding the day. */
export function weekStart(day: string): string {
  const weekday = toUtcDate(day).getUTCDay(); // 0 = Sunday
  return addDays(day, -((weekday + 6) % 7));
}

function lastDayOfMonth(month: string): string {
  const [year, monthNumber] = month.split('-').map(Number) as [number, number];
  return toDay(new Date(Date.UTC(year, monthNumber, 0)));
}

/** "2026-12" moved by whole months ("2026-12", -11 -> "2026-01"). */
function addMonths(month: string, months: number): string {
  const [year, monthNumber] = month.split('-').map(Number) as [number, number];
  return toDay(new Date(Date.UTC(year, monthNumber - 1 + months, 1))).slice(0, 7);
}

/** The Manila hour (0-23) of a moment. */
export function manilaHour(value: Date | string): number {
  return Number(formatInTimeZone(new Date(value), TZ, 'H'));
}

/** The latest moment a report covers: now when it ends today, else the last millisecond of dateTo (Manila). */
export function revenueCutoff(dateTo: string, now: Date = new Date()): Date {
  const endOfDay = manilaRangeBounds(dateTo, dateTo).$lte;
  return manilaDay(now) === dateTo && now < endOfDay ? now : endOfDay;
}

/** The first day of the day/week/month/year holding the day. */
export function periodStart(day: string, groupBy: RevenueGroupBy): string {
  if (groupBy === 'week') return weekStart(day);
  if (groupBy === 'month') return `${day.slice(0, 7)}-01`;
  if (groupBy === 'year') return `${day.slice(0, 4)}-01-01`;
  return day;
}

/** The first day of every day/week/month/year in the range, oldest first (stops after `limit`). */
export function revenuePeriodStarts(dateFrom: string, dateTo: string, groupBy: RevenueGroupBy, limit = Infinity): string[] {
  const starts: string[] = [];
  for (let start = periodStart(dateFrom, groupBy); start <= dateTo && starts.length < limit;) {
    starts.push(start > dateFrom ? start : dateFrom);
    start = groupBy === 'week' ? addDays(start, 7)
      : groupBy === 'month' ? `${addMonths(start.slice(0, 7), 1)}-01`
        : groupBy === 'year' ? `${Number(start.slice(0, 4)) + 1}-01-01`
          : addDays(start, 1);
  }
  return starts;
}

const later = (a: string, b: string) => (a > b ? a : b);
const earlier = (a: string, b: string) => (a < b ? a : b);

// ── Labels (ASCII-safe, so the PDF's built-in font prints them) ──

const LONG_DAY = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
const SHORT_DAY = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' });
const MONTH_YEAR = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'long', year: 'numeric' });

const yearOf = (day: string) => day.slice(0, 4);
const shortDay = (day: string) => SHORT_DAY.format(toUtcDate(day));

/** "Dec 1 - Dec 6, 2026", "Dec 28, 2026 - Jan 3, 2027" or "Dec 31, 2026" for one day. */
export function formatDaySpan(from: string, to: string): string {
  if (from === to) return `${shortDay(from)}, ${yearOf(from)}`;
  if (yearOf(from) === yearOf(to)) return `${shortDay(from)} - ${shortDay(to)}, ${yearOf(to)}`;
  return `${shortDay(from)}, ${yearOf(from)} - ${shortDay(to)}, ${yearOf(to)}`;
}

/** "12/01/2026" for 2026-12-01, as on the report header. */
export function formatReportDay(day: string): string {
  const [year, month, date] = day.split('-');
  return `${month}/${date}/${year}`;
}

export const GROUP_BY_LABELS: Record<RevenueGroupBy, string> = { hour: 'Hour', day: 'Day', week: 'Week', month: 'Month', year: 'Year' };

const clockHour = (hour: number, minutes: string) => `${hour % 12 || 12}:${minutes} ${hour < 12 ? 'AM' : 'PM'}`;

/** "12/08/2026, 12:00 AM - 11:59 PM" for one day, "12/01/2026 - 12/08/2026" for more (2026-12-08). */
export function formatReportRange(dateFrom: string, dateTo: string): string {
  return dateFrom === dateTo
    ? `${formatReportDay(dateFrom)}, 12:00 AM - 11:59 PM`
    : `${formatReportDay(dateFrom)} - ${formatReportDay(dateTo)}`;
}

/**
 * "1:30 PM" when the report ends today and stops counting before the day is over (Manila time), else null.
 */
export function revenueCutoffTime(report: Pick<RevenueReport, 'dateTo' | 'today' | 'cutoffAt'>): string | null {
  if (report.dateTo !== report.today || !report.cutoffAt) return null;
  const cutoff = new Date(report.cutoffAt);
  if (Number.isNaN(cutoff.getTime()) || cutoff >= manilaRangeBounds(report.dateTo, report.dateTo).$lte) return null;
  return formatInTimeZone(cutoff, TZ, 'h:mm a');
}

/**
 * The total's name (2026-12-08): Daily revenue; Week/Month/Year-to-date revenue until the range reaches
 * the last day of its week (Saturday), month or year, then Weekly/Monthly/Yearly revenue; Custom = Total revenue.
 */
export function revenueTotalLabel(interval: RevenueInterval | undefined, dateTo: string): string {
  const date = toUtcDate(dateTo);
  if (interval === 'day') return 'Daily revenue';
  if (interval === 'week') return date.getUTCDay() === 6 ? 'Weekly revenue' : 'Week-to-date revenue';
  if (interval === 'month') return dateTo === lastDayOfMonth(dateTo.slice(0, 7)) ? 'Monthly revenue' : 'Month-to-date revenue';
  if (interval === 'year') return dateTo.slice(5) === '12-31' ? 'Yearly revenue' : 'Year-to-date revenue';
  return 'Total revenue';
}

const METHOD_LABELS: Record<string, string> = {
  cash: 'Cash', gcash: 'GCash', qrph: 'QR Ph', paymongo: 'PayMongo', bank_transfer: 'Bank Transfer', unspecified: 'Unspecified',
};

export const formatMethod = (method?: string) => (method ? METHOD_LABELS[method] || method.replace(/_/g, ' ') : '-');

export function revenueReportFileName(query: { dateFrom: string; dateTo: string; groupBy: RevenueGroupBy }): string {
  return `RMV-Revenue-Report_${query.dateFrom}_to_${query.dateTo}_by-${query.groupBy}.pdf`;
}

// ── Groups ──

/**
 * The hour/day/week/month/year a payment falls in, cut to the report range. `receivedAt` is needed for
 * `hour` (the Manila hour of that moment).
 */
export function revenueBucket(day: string, groupBy: RevenueGroupBy, rangeFrom: string, rangeTo: string, receivedAt?: string) {
  if (groupBy === 'hour') {
    const hour = receivedAt ? manilaHour(receivedAt) : 0;
    return {
      key: `hour:${day}T${String(hour).padStart(2, '0')}`,
      label: `${LONG_DAY.format(toUtcDate(day))}, ${clockHour(hour, '00')} - ${clockHour(hour, '59')}`,
      dateFrom: day,
      dateTo: day,
    };
  }
  let key: string;
  let start: string;
  let end: string;
  if (groupBy === 'week') {
    start = weekStart(day);
    end = addDays(start, 6);
    key = `week:${start}`;
  } else if (groupBy === 'month') {
    key = day.slice(0, 7);
    start = `${key}-01`;
    end = lastDayOfMonth(key);
  } else if (groupBy === 'year') {
    key = yearOf(day);
    start = `${key}-01-01`;
    end = `${key}-12-31`;
  } else {
    key = day;
    start = day;
    end = day;
  }
  const dateFrom = later(start, rangeFrom);
  const dateTo = earlier(end, rangeTo);

  let label: string;
  if (groupBy === 'day') label = LONG_DAY.format(toUtcDate(day));
  else if (groupBy === 'week') label = formatDaySpan(dateFrom, dateTo);
  else if (groupBy === 'month') label = MONTH_YEAR.format(toUtcDate(start));
  else label = key;

  return { key, label, dateFrom, dateTo };
}

// ── Totals (in centavos, so sums never drift) ──

type CentTotals = { revenue: number; count: number; byType: Record<TransactionType, number> };

const emptyCents = (): CentTotals => ({
  revenue: 0,
  count: 0,
  byType: Object.fromEntries(TRANSACTION_TYPES.map((type) => [type, 0])) as Record<TransactionType, number>,
});

const toCents = (amount: number) => Math.round((Number(amount) || 0) * 100);

function addRow(totals: CentTotals, row: RevenueRow) {
  const cents = toCents(row.amount);
  totals.revenue += cents;
  totals.count += 1;
  totals.byType[row.type] += cents;
}

const toPesos = (totals: CentTotals): RevenueTotals => ({
  revenue: totals.revenue / 100,
  count: totals.count,
  byType: Object.fromEntries(TRANSACTION_TYPES.map((type) => [type, totals.byType[type] / 100])) as Record<TransactionType, number>,
});

/**
 * Sorts the rows by time, groups them and adds the totals. Groups are oldest first (the graph's order;
 * the table and PDF list them newest first). Only hours/days/months with at least one payment are listed
 * (a P0 net total still counts), except Weekly (2026-12-08): every day of the range is listed, P0 days
 * included, as long as the week has a payment.
 * When the rows exceed the row limit, the newest rows are listed; totals always count every payment.
 */
export function buildRevenueReport(
  rows: RevenueRow[],
  query: { dateFrom: string; dateTo: string; groupBy: RevenueGroupBy; interval?: RevenueInterval },
  rowLimit = REVENUE_REPORT_ROW_LIMIT,
  context: { today?: string; now?: Date } = {},
): RevenueReport {
  const now = context.now ?? new Date();
  const today = context.today ?? manilaDay(now);
  const cutoff = revenueCutoff(query.dateTo, now);
  const running = query.dateTo === today;
  const currentHour = manilaHour(cutoff);
  // A report that ends today counts payments up to now only (2026-12-08).
  const counted = running ? rows.filter((row) => new Date(row.receivedAt) <= cutoff) : rows;
  const sorted = [...counted].sort((a, b) => a.receivedAt.localeCompare(b.receivedAt) || a.id.localeCompare(b.id));
  const total = emptyCents();
  const byMethod = new Map<string, { cents: number; count: number }>();
  const groups = new Map<string, { group: Omit<RevenueGroup, 'totals'>; cents: CentTotals }>();
  const newGroup = (bucket: ReturnType<typeof revenueBucket>) => ({
    group: {
      ...bucket,
      toDate: running && bucket.dateTo === today && (query.groupBy !== 'hour' || bucket.key.endsWith(`T${String(currentHour).padStart(2, '0')}`)),
      rows: [] as RevenueRow[],
    },
    cents: emptyCents(),
  });
  const periods = query.interval === 'week' && query.groupBy !== 'hour'
    ? revenuePeriodStarts(query.dateFrom, query.dateTo, query.groupBy, REVENUE_REPORT_ZERO_PERIOD_LIMIT + 1)
    : [];
  // No payment at all: no P0 periods, so the screen and PDF show their "No revenue" message.
  if (sorted.length > 0 && periods.length <= REVENUE_REPORT_ZERO_PERIOD_LIMIT) {
    for (const start of periods) {
      const bucket = revenueBucket(start, query.groupBy, query.dateFrom, query.dateTo);
      groups.set(bucket.key, newGroup(bucket));
    }
  }
  const firstListed = Math.max(0, sorted.length - rowLimit);
  let listed = 0;

  for (const [index, row] of sorted.entries()) {
    addRow(total, row);
    const method = row.method || 'unspecified';
    const methodTotal = byMethod.get(method) ?? { cents: 0, count: 0 };
    methodTotal.cents += toCents(row.amount);
    methodTotal.count += 1;
    byMethod.set(method, methodTotal);

    const bucket = revenueBucket(row.day, query.groupBy, query.dateFrom, query.dateTo, row.receivedAt);
    let entry = groups.get(bucket.key);
    if (!entry) {
      entry = newGroup(bucket);
      groups.set(bucket.key, entry);
    }
    addRow(entry.cents, row);
    if (index >= firstListed) {
      entry.group.rows.push(row);
      listed += 1;
    }
  }

  return {
    dateFrom: query.dateFrom,
    dateTo: query.dateTo,
    groupBy: query.groupBy,
    ...(query.interval ? { interval: query.interval } : {}),
    today,
    cutoffAt: cutoff.toISOString(),
    totals: {
      ...toPesos(total),
      byMethod: [...byMethod.entries()]
        .map(([method, entry]) => ({ method, amount: entry.cents / 100, count: entry.count }))
        .sort((a, b) => b.amount - a.amount),
    },
    groups: [...groups.values()]
      .sort((a, b) => a.group.dateFrom.localeCompare(b.group.dateFrom))
      .map(({ group, cents }) => ({ ...group, totals: toPesos(cents) })),
    rowCount: listed,
    rowLimitReached: listed < sorted.length,
  };
}
