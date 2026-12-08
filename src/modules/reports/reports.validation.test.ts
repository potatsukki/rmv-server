import { describe, expect, it, vi } from 'vitest';
import { revenueReportQuerySchema } from './reports.validation.js';

const issues = (input: Record<string, unknown>) => {
  const result = revenueReportQuerySchema.safeParse(input);
  return result.success ? [] : result.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message }));
};

describe('Revenue Report query', () => {
  it('needs the From and To dates; Group By starts at Day', () => {
    expect(revenueReportQuerySchema.parse({ dateFrom: '2026-12-01', dateTo: '2026-12-04' }))
      .toEqual({ dateFrom: '2026-12-01', dateTo: '2026-12-04', groupBy: 'day' });
    expect(issues({ dateTo: '2026-12-04' }).map((issue) => issue.path)).toEqual(['dateFrom']);
    expect(issues({ dateFrom: '2026-12-01' }).map((issue) => issue.path)).toEqual(['dateTo']);
  });

  it.each(['day', 'week', 'month', 'year'])('accepts Group By %s', (groupBy) => {
    expect(issues({ dateFrom: '2026-12-04', dateTo: '2026-12-04', groupBy })).toEqual([]);
  });

  it('rejects any other Group By', () => {
    expect(issues({ dateFrom: '2026-12-01', dateTo: '2026-12-04', groupBy: 'quarter' }).map((issue) => issue.path)).toEqual(['groupBy']);
    // 2026-12-08: by hour only for one day; the Report Interval is optional and checked.
    expect(issues({ dateFrom: '2026-12-04', dateTo: '2026-12-04', groupBy: 'hour', interval: 'day' })).toEqual([]);
    expect(issues({ dateFrom: '2026-12-01', dateTo: '2026-12-04', groupBy: 'hour' }))
      .toEqual([{ path: 'groupBy', message: 'Group by hour needs a one-day range' }]);
    expect(issues({ dateFrom: '2026-12-01', dateTo: '2026-12-04', groupBy: 'day', interval: 'week' })).toEqual([]);
    expect(issues({ dateFrom: '2026-12-01', dateTo: '2026-12-04', interval: 'fortnight' }).map((issue) => issue.path)).toEqual(['interval']);
  });

  it.each(['2026-02-30', '12/01/2026', '2026-12-1', ''])('rejects the date %j', (dateFrom) => {
    expect(issues({ dateFrom, dateTo: '2026-12-04' })).toEqual([{ path: 'dateFrom', message: 'Use a real date as YYYY-MM-DD' }]);
  });

  it('needs the From date on or before the To date', () => {
    expect(issues({ dateFrom: '2026-12-05', dateTo: '2026-12-04' }))
      .toEqual([{ path: 'dateTo', message: 'The From date must be on or before the To date' }]);
  });

  it('allows a range of up to ten years', () => {
    expect(issues({ dateFrom: '2016-12-07', dateTo: '2026-12-04', groupBy: 'year' })).toEqual([]);
    expect(issues({ dateFrom: '2016-01-01', dateTo: '2026-12-04', groupBy: 'year' }))
      .toEqual([{ path: 'dateTo', message: 'Choose a date range of 10 years or less' }]);
  });

  it('turns away a To date after today in Manila (screen and PDF use this one schema)', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-05T15:30:00Z')); // 11:30 PM Dec 5 in Manila
    try {
      expect(issues({ dateFrom: '2026-12-01', dateTo: '2026-12-05' })).toEqual([]);
      expect(issues({ dateFrom: '2026-12-01', dateTo: '2026-12-06' })).toEqual([{ path: 'dateTo', message: 'Dates cannot be in the future' }]);
      vi.setSystemTime(new Date('2026-12-05T16:30:00Z')); // 12:30 AM Dec 6 in Manila
      expect(issues({ dateFrom: '2026-12-01', dateTo: '2026-12-06' })).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});
