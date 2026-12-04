import { describe, expect, it } from 'vitest';
import { TRANSACTION_TYPES } from '../payments/transactions.service.js';
import {
  addDays, buildRevenueReport, daysBetween, formatDaySpan, formatMethod, formatReportDay, isCalendarDay,
  manilaDay, manilaRangeBounds, revenueBucket, revenueReportFileName, weekStart, type RevenueRow,
} from './revenue-report.js';

// Revenue Report (2026-12-04). Calendar used below: 2026-12-01 is a Tuesday, so the week of
// Monday Nov 30 to Sunday Dec 6 holds Dec 1 to Dec 6.

describe('Manila days', () => {
  it('puts a payment on its Manila calendar day', () => {
    expect(manilaDay('2026-12-03T16:30:00.000Z')).toBe('2026-12-04'); // 12:30 AM, Dec 4 in Manila
    expect(manilaDay('2026-12-03T15:59:59.999Z')).toBe('2026-12-03'); // 11:59 PM, Dec 3
    expect(manilaDay(new Date('2026-12-01T02:00:00.000Z'))).toBe('2026-12-01');
  });

  it('filters from the first to the last millisecond of the Manila days', () => {
    expect(manilaRangeBounds('2026-12-01', '2026-12-04')).toEqual({
      $gte: new Date('2026-11-30T16:00:00.000Z'),
      $lte: new Date('2026-12-04T15:59:59.999Z'),
    });
  });

  it.each([
    ['2026-12-04', true], ['2024-02-29', true], ['2026-02-29', false], ['2026-02-30', false],
    ['2026-13-01', false], ['2026-12-4', false], ['12/04/2026', false], ['', false],
  ])('isCalendarDay(%j) is %s', (value, expected) => {
    expect(isCalendarDay(value)).toBe(expected);
  });

  it('counts days and finds the Monday of each week', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2024-03-01', -1)).toBe('2024-02-29');
    expect(daysBetween('2026-12-01', '2026-12-04')).toBe(3);
    expect(daysBetween('2026-12-04', '2026-12-04')).toBe(0);
    expect(weekStart('2026-11-30')).toBe('2026-11-30'); // Monday
    expect(weekStart('2026-12-01')).toBe('2026-11-30'); // Tuesday
    expect(weekStart('2026-12-06')).toBe('2026-11-30'); // Sunday ends the week
    expect(weekStart('2026-12-07')).toBe('2026-12-07');
  });
});

describe('labels', () => {
  it('writes day spans and header dates like the report', () => {
    expect(formatDaySpan('2026-12-01', '2026-12-06')).toBe('Dec 1 - Dec 6, 2026');
    expect(formatDaySpan('2026-12-28', '2027-01-03')).toBe('Dec 28, 2026 - Jan 3, 2027');
    expect(formatDaySpan('2026-12-31', '2026-12-31')).toBe('Dec 31, 2026');
    expect(formatReportDay('2026-12-01')).toBe('12/01/2026');
  });

  it('names the payment methods and the PDF file', () => {
    expect(formatMethod('cash')).toBe('Cash');
    expect(formatMethod('gcash')).toBe('GCash');
    expect(formatMethod('qrph')).toBe('QR Ph');
    expect(formatMethod('bank_transfer')).toBe('Bank Transfer');
    expect(formatMethod('new_method')).toBe('new method');
    expect(formatMethod(undefined)).toBe('-');
    expect(revenueReportFileName({ dateFrom: '2026-12-01', dateTo: '2026-12-04', groupBy: 'week' }))
      .toBe('RMV-Revenue-Report_2026-12-01_to_2026-12-04_by-week.pdf');
  });
});

describe('revenueBucket', () => {
  it('Day: one group per Manila day', () => {
    expect(revenueBucket('2026-12-02', 'day', '2026-12-01', '2026-12-04')).toEqual({
      key: '2026-12-02', label: 'Wednesday, December 2, 2026', dateFrom: '2026-12-02', dateTo: '2026-12-02',
    });
  });

  it('Week: Monday to Sunday, cut to the From and To dates', () => {
    expect(revenueBucket('2026-12-03', 'week', '2026-12-01', '2026-12-31')).toEqual({
      key: 'week:2026-11-30', label: 'Dec 1 - Dec 6, 2026', dateFrom: '2026-12-01', dateTo: '2026-12-06',
    });
    expect(revenueBucket('2026-12-08', 'week', '2026-12-01', '2026-12-31')).toEqual({
      key: 'week:2026-12-07', label: 'Dec 7 - Dec 13, 2026', dateFrom: '2026-12-07', dateTo: '2026-12-13',
    });
    expect(revenueBucket('2026-12-29', 'week', '2026-12-01', '2026-12-31')).toEqual({
      key: 'week:2026-12-28', label: 'Dec 28 - Dec 31, 2026', dateFrom: '2026-12-28', dateTo: '2026-12-31',
    });
    expect(revenueBucket('2027-01-02', 'week', '2026-12-01', '2027-01-31')).toEqual({
      key: 'week:2026-12-28', label: 'Dec 28, 2026 - Jan 3, 2027', dateFrom: '2026-12-28', dateTo: '2027-01-03',
    });
  });

  it('Month: the calendar month, cut to the range', () => {
    expect(revenueBucket('2026-01-20', 'month', '2026-01-15', '2026-12-04')).toEqual({
      key: '2026-01', label: 'January 2026', dateFrom: '2026-01-15', dateTo: '2026-01-31',
    });
    expect(revenueBucket('2026-12-04', 'month', '2026-01-15', '2026-12-04')).toEqual({
      key: '2026-12', label: 'December 2026', dateFrom: '2026-12-01', dateTo: '2026-12-04',
    });
    expect(revenueBucket('2028-02-10', 'month', '2028-01-01', '2028-12-31')).toEqual({
      key: '2028-02', label: 'February 2028', dateFrom: '2028-02-01', dateTo: '2028-02-29',
    });
  });

  it('Year: the calendar year, cut to the range', () => {
    expect(revenueBucket('2025-12-01', 'year', '2025-11-01', '2027-03-31')).toEqual({
      key: '2025', label: '2025', dateFrom: '2025-11-01', dateTo: '2025-12-31',
    });
    expect(revenueBucket('2026-06-01', 'year', '2025-11-01', '2027-03-31')).toEqual({
      key: '2026', label: '2026', dateFrom: '2026-01-01', dateTo: '2026-12-31',
    });
  });
});

describe('buildRevenueReport', () => {
  const row = (id: string, receivedAt: string, extra: Partial<RevenueRow> = {}): RevenueRow => ({
    id,
    source: 'payment',
    receivedAt,
    day: manilaDay(receivedAt),
    customerName: 'Lindsay Tredes',
    type: 'project_payment',
    description: 'Down Payment — Railings Project',
    method: 'cash',
    amount: 0,
    ...extra,
  });

  const rows: RevenueRow[] = [
    row('a', '2026-12-01T02:00:00.000Z', { amount: 10_000.1 }),
    row('b', '2026-12-02T03:00:00.000Z', { type: 'design_fee', method: 'gcash', amount: 1_000.2 }),
    row('c', '2026-12-01T01:00:00.000Z', { source: 'appointment', type: 'ocular_fee', method: 'qrph', amount: 1_500.3 }),
    row('d', '2026-12-03T16:30:00.000Z', { type: 'revision_fee', method: undefined, amount: 500 }), // Dec 4, 12:30 AM
    row('f', '2026-12-07T05:00:00.000Z', { amount: 0.2 }),
    row('e', '2026-12-07T05:00:00.000Z', { amount: 0.1 }),
  ];
  const range = { dateFrom: '2026-12-01', dateTo: '2026-12-07' };
  const summary = (report: ReturnType<typeof buildRevenueReport>) => report.groups.map((group) => ({
    key: group.key, label: group.label, from: group.dateFrom, to: group.dateTo,
    ids: group.rows.map((item) => item.id), revenue: group.totals.revenue, count: group.totals.count,
  }));

  it('Day: groups by Manila day in time order, leaves out days without payments and totals in centavos', () => {
    const report = buildRevenueReport(rows, { ...range, groupBy: 'day' });
    expect(summary(report)).toEqual([
      { key: '2026-12-01', label: 'Tuesday, December 1, 2026', from: '2026-12-01', to: '2026-12-01', ids: ['c', 'a'], revenue: 11_500.4, count: 2 },
      { key: '2026-12-02', label: 'Wednesday, December 2, 2026', from: '2026-12-02', to: '2026-12-02', ids: ['b'], revenue: 1_000.2, count: 1 },
      { key: '2026-12-04', label: 'Friday, December 4, 2026', from: '2026-12-04', to: '2026-12-04', ids: ['d'], revenue: 500, count: 1 },
      { key: '2026-12-07', label: 'Monday, December 7, 2026', from: '2026-12-07', to: '2026-12-07', ids: ['e', 'f'], revenue: 0.3, count: 2 },
    ]);
    expect(report.totals).toEqual({
      revenue: 13_000.9,
      count: 6,
      byType: { project_payment: 10_000.4, design_fee: 1_000.2, revision_fee: 500, ocular_fee: 1_500.3 },
      byMethod: [
        { method: 'cash', amount: 10_000.4, count: 3 },
        { method: 'qrph', amount: 1_500.3, count: 1 },
        { method: 'gcash', amount: 1_000.2, count: 1 },
        { method: 'unspecified', amount: 500, count: 1 },
      ],
    });
    expect(report.groups[0]!.totals.byType).toEqual({ project_payment: 10_000.1, design_fee: 0, revision_fee: 0, ocular_fee: 1_500.3 });
    expect(report).toMatchObject({ dateFrom: '2026-12-01', dateTo: '2026-12-07', groupBy: 'day', rowCount: 6, rowLimitReached: false });
    expect(rows.map((item) => item.id)).toEqual(['a', 'b', 'c', 'd', 'f', 'e']); // the input is not reordered
  });

  it('Week: Monday-to-Sunday groups cut to the range', () => {
    expect(summary(buildRevenueReport(rows, { ...range, groupBy: 'week' }))).toEqual([
      { key: 'week:2026-11-30', label: 'Dec 1 - Dec 6, 2026', from: '2026-12-01', to: '2026-12-06', ids: ['c', 'a', 'b', 'd'], revenue: 13_000.6, count: 4 },
      { key: 'week:2026-12-07', label: 'Dec 7, 2026', from: '2026-12-07', to: '2026-12-07', ids: ['e', 'f'], revenue: 0.3, count: 2 },
    ]);
  });

  it('Month and Year: one group each here', () => {
    expect(summary(buildRevenueReport(rows, { ...range, groupBy: 'month' }))).toEqual([
      { key: '2026-12', label: 'December 2026', from: '2026-12-01', to: '2026-12-07', ids: ['c', 'a', 'b', 'd', 'e', 'f'], revenue: 13_000.9, count: 6 },
    ]);
    expect(summary(buildRevenueReport(rows, { ...range, groupBy: 'year' }))).toEqual([
      { key: '2026', label: '2026', from: '2026-12-01', to: '2026-12-07', ids: ['c', 'a', 'b', 'd', 'e', 'f'], revenue: 13_000.9, count: 6 },
    ]);
  });

  it('lists at most the row limit, but the totals still count every payment', () => {
    const report = buildRevenueReport(rows, { ...range, groupBy: 'day' }, 3);
    expect(summary(report).map(({ ids, revenue, count }) => ({ ids, revenue, count }))).toEqual([
      { ids: ['c', 'a'], revenue: 11_500.4, count: 2 },
      { ids: ['b'], revenue: 1_000.2, count: 1 },
      { ids: [], revenue: 500, count: 1 },
      { ids: [], revenue: 0.3, count: 2 },
    ]);
    expect(report).toMatchObject({ rowCount: 3, rowLimitReached: true, totals: { revenue: 13_000.9, count: 6 } });
  });

  it('is empty, with zero totals, when no payment was received', () => {
    expect(buildRevenueReport([], { ...range, groupBy: 'month' })).toEqual({
      dateFrom: '2026-12-01',
      dateTo: '2026-12-07',
      groupBy: 'month',
      totals: { revenue: 0, count: 0, byType: Object.fromEntries(TRANSACTION_TYPES.map((type) => [type, 0])), byMethod: [] },
      groups: [],
      rowCount: 0,
      rowLimitReached: false,
    });
  });
});
