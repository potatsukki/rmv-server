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

export const REVENUE_GROUP_BY = ['day', 'week', 'month', 'year'] as const;
export type RevenueGroupBy = (typeof REVENUE_GROUP_BY)[number];

/** Same cap as the Transaction History CSV export. Totals always count every payment. */
export const REVENUE_REPORT_ROW_LIMIT = 5000;
/** A range may cover at most about ten years. */
export const REVENUE_REPORT_MAX_DAYS = 3660;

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
  totals: RevenueTotals;
  rows: RevenueRow[];
}

export interface RevenueReport {
  dateFrom: string;
  dateTo: string;
  groupBy: RevenueGroupBy;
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

export const GROUP_BY_LABELS: Record<RevenueGroupBy, string> = { day: 'Day', week: 'Week', month: 'Month', year: 'Year' };

const METHOD_LABELS: Record<string, string> = {
  cash: 'Cash', gcash: 'GCash', qrph: 'QR Ph', paymongo: 'PayMongo', bank_transfer: 'Bank Transfer', unspecified: 'Unspecified',
};

export const formatMethod = (method?: string) => (method ? METHOD_LABELS[method] || method.replace(/_/g, ' ') : '-');

export function revenueReportFileName(query: { dateFrom: string; dateTo: string; groupBy: RevenueGroupBy }): string {
  return `RMV-Revenue-Report_${query.dateFrom}_to_${query.dateTo}_by-${query.groupBy}.pdf`;
}

// ── Groups ──

/** The day/week/month/year a Manila day falls in, cut to the report range. */
export function revenueBucket(day: string, groupBy: RevenueGroupBy, rangeFrom: string, rangeTo: string) {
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

/** Sorts the rows by time, groups them and adds the totals. Empty days/weeks/months are left out. */
export function buildRevenueReport(
  rows: RevenueRow[],
  query: { dateFrom: string; dateTo: string; groupBy: RevenueGroupBy },
  rowLimit = REVENUE_REPORT_ROW_LIMIT,
): RevenueReport {
  const sorted = [...rows].sort((a, b) => a.receivedAt.localeCompare(b.receivedAt) || a.id.localeCompare(b.id));
  const total = emptyCents();
  const byMethod = new Map<string, { cents: number; count: number }>();
  const groups = new Map<string, { group: Omit<RevenueGroup, 'totals'>; cents: CentTotals }>();
  let listed = 0;

  for (const row of sorted) {
    addRow(total, row);
    const method = row.method || 'unspecified';
    const methodTotal = byMethod.get(method) ?? { cents: 0, count: 0 };
    methodTotal.cents += toCents(row.amount);
    methodTotal.count += 1;
    byMethod.set(method, methodTotal);

    const bucket = revenueBucket(row.day, query.groupBy, query.dateFrom, query.dateTo);
    let entry = groups.get(bucket.key);
    if (!entry) {
      entry = { group: { ...bucket, rows: [] }, cents: emptyCents() };
      groups.set(bucket.key, entry);
    }
    addRow(entry.cents, row);
    if (listed < rowLimit) {
      entry.group.rows.push(row);
      listed += 1;
    }
  }

  return {
    dateFrom: query.dateFrom,
    dateTo: query.dateTo,
    groupBy: query.groupBy,
    totals: {
      ...toPesos(total),
      byMethod: [...byMethod.entries()]
        .map(([method, entry]) => ({ method, amount: entry.cents / 100, count: entry.count }))
        .sort((a, b) => b.amount - a.amount),
    },
    groups: [...groups.values()].map(({ group, cents }) => ({ ...group, totals: toPesos(cents) })),
    rowCount: listed,
    rowLimitReached: listed < sorted.length,
  };
}
