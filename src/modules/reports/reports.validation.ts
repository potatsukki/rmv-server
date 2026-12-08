import { z } from 'zod';
import { REVENUE_GROUP_BY, REVENUE_INTERVALS, REVENUE_REPORT_MAX_DAYS, daysBetween, isCalendarDay, manilaDay } from './revenue-report.js';

const reportDay = z.string().refine(isCalendarDay, 'Use a real date as YYYY-MM-DD');
// The range checks only judge two valid days; a bad day already has its own message.
const validDays = (query: { dateFrom?: string; dateTo?: string }) =>
  isCalendarDay(String(query.dateFrom)) && isCalendarDay(String(query.dateTo));

// ── Admin/Cashier: Revenue Report (GET /reports/revenue-report and /pdf, same checks for screen and PDF) ──
// From..To in Manila days, today and earlier only (2026-12-05).
export const revenueReportQuerySchema = z.object({
  dateFrom: reportDay,
  dateTo: reportDay,
  groupBy: z.enum(REVENUE_GROUP_BY).default('day'),
  // The web's Report Interval (2026-12-08): Weekly lists its P0 days and the PDF says "Sun to Sat".
  interval: z.enum(REVENUE_INTERVALS).optional(),
})
  // By hour only for one day (the Daily interval), at most 24 groups.
  .refine((query) => query.groupBy !== 'hour' || !validDays(query) || query.dateFrom === query.dateTo, {
    message: 'Group by hour needs a one-day range',
    path: ['groupBy'],
  })
  .refine((query) => !validDays(query) || query.dateFrom <= query.dateTo, {
    message: 'The From date must be on or before the To date',
    path: ['dateTo'],
  })
  .refine((query) => !validDays(query) || query.dateTo <= manilaDay(new Date()), {
    message: 'Dates cannot be in the future',
    path: ['dateTo'],
  })
  .refine((query) => !validDays(query) || daysBetween(query.dateFrom, query.dateTo) <= REVENUE_REPORT_MAX_DAYS, {
    message: 'Choose a date range of 10 years or less',
    path: ['dateTo'],
  });

export type RevenueReportQuery = z.infer<typeof revenueReportQuerySchema>;
