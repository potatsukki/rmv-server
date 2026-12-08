import { describe, expect, it } from 'vitest';
import { TRANSACTION_TYPES } from '../payments/transactions.service.js';
import {
  addDays, buildRevenueReport, daysBetween, formatDaySpan, formatMethod, formatReportDay, formatReportRange, isCalendarDay,
  manilaDay, manilaRangeBounds, revenueBucket, revenueCutoff, revenueCutoffTime, revenuePeriodStarts, revenueReportFileName,
  revenueTotalLabel, weekStart, type RevenueRow,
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

  it('Day: groups by Manila day in time order, lists only days with payments (2026-12-08) and totals in centavos', () => {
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

  it('lists at most the row limit (the newest rows), but the totals still count every payment', () => {
    const report = buildRevenueReport(rows, { ...range, groupBy: 'week' }, 3);
    expect(summary(report).map(({ ids, revenue, count }) => ({ ids, revenue, count }))).toEqual([
      { ids: ['d'], revenue: 13_000.6, count: 4 },
      { ids: ['e', 'f'], revenue: 0.3, count: 2 },
    ]);
    expect(report).toMatchObject({ rowCount: 3, rowLimitReached: true, totals: { revenue: 13_000.9, count: 6 } });
  });

  it('is P0 with no periods listed when no payment was received (the "No revenue" message shows), Weekly too', () => {
    const now = new Date('2026-12-07T05:30:00.000Z'); // Mon Dec 7, 1:30 PM Manila
    expect(buildRevenueReport([], { ...range, groupBy: 'month' }, undefined, { today: '2026-12-07', now })).toEqual({
      dateFrom: '2026-12-01',
      dateTo: '2026-12-07',
      groupBy: 'month',
      today: '2026-12-07',
      cutoffAt: '2026-12-07T05:30:00.000Z',
      totals: { revenue: 0, count: 0, byType: Object.fromEntries(TRANSACTION_TYPES.map((type) => [type, 0])), byMethod: [] },
      groups: [],
      rowCount: 0,
      rowLimitReached: false,
    });
    expect(buildRevenueReport([], { dateFrom: '2026-12-06', dateTo: '2026-12-07', groupBy: 'day', interval: 'week' }, undefined, { today: '2026-12-07', now }).groups).toEqual([]);
  });

  it('marks only the period holding today as To Date, and only when the report ends today', () => {
    const toDate = (dateTo: string, today: string) => buildRevenueReport(rows, { dateFrom: '2026-11-01', dateTo, groupBy: 'month' }, undefined, { today })
      .groups.map((group) => `${group.key}:${group.toDate}`);
    expect(toDate('2026-12-07', '2026-12-07')).toEqual(['2026-12:true']);
    expect(toDate('2026-12-07', '2026-12-20')).toEqual(['2026-12:false']); // a past range
  });

  it('lists only the periods with payments on any range (2026-12-08): no P0 placeholders', () => {
    const report = buildRevenueReport(rows, { dateFrom: '2026-01-01', dateTo: '2026-12-07', groupBy: 'day' }, undefined, { today: '2026-12-07' });
    expect(report.groups.map((group) => group.key)).toEqual(['2026-12-01', '2026-12-02', '2026-12-04', '2026-12-07']);
    const oneRow = rows.slice(0, 1);
    expect(buildRevenueReport(oneRow, { dateFrom: '2026-10-01', dateTo: '2026-12-01', groupBy: 'day' }).groups).toHaveLength(1);
    expect(buildRevenueReport(rows, { dateFrom: '2026-01-01', dateTo: '2026-12-07', groupBy: 'month', interval: 'year' }).groups.map((group) => group.key))
      .toEqual(['2026-12']);
  });

  it('Weekly (interval=week, Sun to Sat): every day Sunday to today is listed, P0 days included', () => {
    const now = new Date('2026-12-08T05:30:00.000Z'); // Tue Dec 8, 1:30 PM Manila
    const weekRows = [row('w1', '2026-12-08T01:00:00.000Z', { amount: 2_000 })];
    const report = buildRevenueReport(weekRows, { dateFrom: '2026-12-06', dateTo: '2026-12-08', groupBy: 'day', interval: 'week' }, undefined, { now });
    expect(report.groups.map((group) => `${group.key}:${group.totals.revenue}:${group.totals.count}${group.toDate ? ':to-date' : ''}`))
      .toEqual(['2026-12-06:0:0', '2026-12-07:0:0', '2026-12-08:2000:1:to-date']);
    expect(report.interval).toBe('week');
    // Monthly lists only the day with a payment.
    expect(buildRevenueReport(weekRows, { dateFrom: '2026-12-01', dateTo: '2026-12-08', groupBy: 'day', interval: 'month' }, undefined, { now })
      .groups.map((group) => group.key)).toEqual(['2026-12-08']);
  });

  it('keeps a group whose payments net to P0 (it has payments)', () => {
    const net = [row('p', '2026-12-02T02:00:00.000Z', { amount: 500 }), row('n', '2026-12-02T03:00:00.000Z', { amount: -500 })];
    const report = buildRevenueReport(net, { ...range, groupBy: 'day' });
    expect(report.groups.map((group) => [group.key, group.totals.revenue, group.totals.count])).toEqual([['2026-12-02', 0, 2]]);
  });

  it('gives the same Grand Total for every grouping of one range', () => {
    const totals = (['day', 'week', 'month', 'year'] as const).map((groupBy) => {
      const report = buildRevenueReport(rows, { ...range, groupBy });
      return [report.totals.revenue, report.groups.reduce((sum, group) => sum + group.totals.count, 0)];
    });
    expect(new Set(totals.map(String)).size).toBe(1);
  });
});

describe('month ends (2026-12-05 spec, today fixed at Sat Dec 5, 2026 in Manila)', () => {
  const row = (id: string, receivedAt: string, amount: number): RevenueRow => ({
    id, source: 'payment', receivedAt, day: manilaDay(receivedAt), customerName: 'Ivy Cruz', type: 'project_payment',
    description: 'Progress Payment', method: 'cash', amount,
  });
  // Nov 30, 11:59:59 PM and Dec 1, 12:00:00 AM in Manila (both Nov 30 in UTC).
  const beforeMidnight = row('nov30', '2026-11-30T15:59:59.000Z', 5000);
  const afterMidnight = row('dec1', '2026-11-30T16:00:00.000Z', 7000);
  const dec4 = row('dec4', '2026-12-04T02:00:00.000Z', 1000);
  const today = '2026-12-05';

  it('puts a payment just before Manila midnight in November and one just after in December', () => {
    expect([beforeMidnight.day, afterMidnight.day]).toEqual(['2026-11-30', '2026-12-01']);
    // The database query bounds for Nov 1-30 end at Nov 30 11:59:59.999 PM Manila.
    const november = manilaRangeBounds('2026-11-01', '2026-11-30');
    expect(new Date(beforeMidnight.receivedAt) <= november.$lte).toBe(true);
    expect(new Date(afterMidnight.receivedAt) <= november.$lte).toBe(false);
    const monthly = buildRevenueReport([beforeMidnight, afterMidnight, dec4], { dateFrom: '2026-11-01', dateTo: today, groupBy: 'month' }, undefined, { today });
    expect(monthly.groups.map((group) => [group.key, group.rows.map((item) => item.id), group.totals.revenue])).toEqual([
      ['2026-11', ['nov30'], 5000], ['2026-12', ['dec1', 'dec4'], 8000],
    ]);
  });

  it('Dec 1-5 by day lists only Dec 1 and Dec 4 (days with payments), Monthly one December group for Dec 1-5, same Grand Total', () => {
    const rows = [afterMidnight, dec4];
    const daily = buildRevenueReport(rows, { dateFrom: '2026-12-01', dateTo: today, groupBy: 'day' }, undefined, { today });
    expect(daily.groups.map((group) => `${group.key}:${group.totals.revenue}${group.toDate ? ':to-date' : ''}`)).toEqual([
      '2026-12-01:7000', '2026-12-04:1000',
    ]);
    const monthly = buildRevenueReport(rows, { dateFrom: '2026-12-01', dateTo: today, groupBy: 'month' }, undefined, { today });
    expect(monthly.groups.map((group) => [group.label, group.dateFrom, group.dateTo, group.toDate])).toEqual([['December 2026', '2026-12-01', '2026-12-05', true]]);
    expect(monthly.totals.revenue).toBe(daily.totals.revenue);
  });

  it('a full past month (Nov 1-30 on Dec 5, Dec 1-31 on Jan 1) is a whole month, not To Date', () => {
    const november = buildRevenueReport([beforeMidnight], { dateFrom: '2026-11-01', dateTo: '2026-11-30', groupBy: 'month' }, undefined, { today });
    expect(november.groups.map((group) => [group.label, group.dateFrom, group.dateTo, group.toDate])).toEqual([['November 2026', '2026-11-01', '2026-11-30', false]]);
    const december = buildRevenueReport([afterMidnight, dec4], { dateFrom: '2026-12-01', dateTo: '2026-12-31', groupBy: 'month' }, undefined, { today: '2027-01-01' });
    expect(december.groups.map((group) => [group.dateFrom, group.dateTo, group.toDate, group.totals.revenue])).toEqual([['2026-12-01', '2026-12-31', false, 8000]]);
  });
});

describe('Daily by hour and the cutoff (2026-12-08, today Tue Dec 8, 1:30 PM Manila)', () => {
  const now = new Date('2026-12-08T05:30:00.000Z');
  const today = '2026-12-08';
  const row = (id: string, manilaTime: string, amount: number): RevenueRow => {
    const receivedAt = new Date(`${today}T${manilaTime}:00.000+08:00`).toISOString();
    return { id, source: 'payment', receivedAt, day: manilaDay(receivedAt), customerName: 'Ivy Cruz', type: 'project_payment', description: 'Progress Payment', method: 'cash', amount };
  };
  const rows = [row('h8', '08:15', 1000), row('h13a', '13:10', 2000), row('h13b', '13:45', 4000), row('h10', '10:30', 3000)];
  const daily = (rowLimit?: number) => buildRevenueReport(rows, { dateFrom: today, dateTo: today, groupBy: 'hour', interval: 'day' }, rowLimit, { now });

  it('groups by Manila hour, only hours with payments, and the current hour stops at 1:30 PM', () => {
    const report = daily();
    expect(report.groups.map((group) => [group.key, group.label, group.totals.revenue, group.toDate])).toEqual([
      ['hour:2026-12-08T08', 'Tuesday, December 8, 2026, 8:00 AM - 8:59 AM', 1000, false],
      ['hour:2026-12-08T10', 'Tuesday, December 8, 2026, 10:00 AM - 10:59 AM', 3000, false],
      ['hour:2026-12-08T13', 'Tuesday, December 8, 2026, 1:00 PM - 1:59 PM', 2000, true], // 1:45 PM not yet counted
    ]);
    expect(report).toMatchObject({ totals: { revenue: 6000, count: 3 }, cutoffAt: now.toISOString(), today });
    expect(revenueCutoffTime(report)).toBe('1:30 PM');
  });

  it('keeps the hourly totals right when the listed rows are capped', () => {
    const report = daily(1);
    expect(report.groups.map((group) => [group.totals.revenue, group.rows.length])).toEqual([[1000, 0], [3000, 0], [2000, 1]]);
    expect(report).toMatchObject({ rowLimitReached: true, totals: { revenue: 6000 } });
  });

  it('a past day counts to its end (no "through" time)', () => {
    const past = buildRevenueReport(rows, { dateFrom: today, dateTo: today, groupBy: 'hour' }, undefined, { now: new Date('2026-12-09T02:00:00.000Z') });
    expect(past.totals.revenue).toBe(10000);
    expect(past.cutoffAt).toBe('2026-12-08T15:59:59.999Z');
    expect(revenueCutoffTime(past)).toBeNull();
    expect(revenueCutoff('2026-12-08', now)).toEqual(now);
  });

  it('names the range and the total by interval', () => {
    expect(formatReportRange(today, today)).toBe('12/08/2026, 12:00 AM - 11:59 PM');
    expect(formatReportRange('2026-12-06', today)).toBe('12/06/2026 - 12/08/2026');
    expect(revenueTotalLabel('day', today)).toBe('Daily revenue');
    expect(revenueTotalLabel('week', today)).toBe('Week-to-date revenue');
    expect(revenueTotalLabel('week', '2026-12-12')).toBe('Weekly revenue'); // Saturday
    expect(revenueTotalLabel('month', today)).toBe('Month-to-date revenue');
    expect(revenueTotalLabel('month', '2026-12-31')).toBe('Monthly revenue');
    expect(revenueTotalLabel('month', '2028-02-29')).toBe('Monthly revenue');
    expect(revenueTotalLabel('year', today)).toBe('Year-to-date revenue');
    expect(revenueTotalLabel('year', '2026-12-31')).toBe('Yearly revenue');
    expect(revenueTotalLabel('custom', today)).toBe('Total revenue');
    expect(revenueTotalLabel(undefined, today)).toBe('Total revenue');
  });
});

describe('revenuePeriodStarts', () => {
  it('lists every period of the range oldest first, the first one cut to the From date', () => {
    expect(revenuePeriodStarts('2026-11-18', '2026-12-05', 'week')).toEqual(['2026-11-18', '2026-11-23', '2026-11-30']);
    expect(revenuePeriodStarts('2025-11-15', '2026-02-02', 'month')).toEqual(['2025-11-15', '2025-12-01', '2026-01-01', '2026-02-01']);
    expect(revenuePeriodStarts('2024-06-01', '2026-12-05', 'year')).toEqual(['2024-06-01', '2025-01-01', '2026-01-01']);
    expect(revenuePeriodStarts('2026-12-30', '2027-01-02', 'day')).toEqual(['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02']);
    expect(revenuePeriodStarts('2026-01-01', '2026-12-31', 'day', 5)).toHaveLength(5);
  });
});
