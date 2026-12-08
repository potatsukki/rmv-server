import { inflateSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('../utils/logger.js', () => ({ logger: { info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() } }));

import { buildRevenueReport, manilaDay, type RevenueRow } from '../modules/reports/revenue-report.js';
import { generateRevenueReportPdf, loadReportLogo } from './revenue-report-pdf.service.js';

const TYPES = ['project_payment', 'design_fee', 'revision_fee', 'ocular_fee'] as const;

function rows(count: number): RevenueRow[] {
  return Array.from({ length: count }, (_, index) => {
    const receivedAt = new Date(Date.UTC(2026, 11, 1 + (index % 4), 1 + (index % 9))).toISOString();
    return {
      id: `p-${String(index).padStart(4, '0')}`,
      source: 'payment',
      receivedAt,
      day: manilaDay(receivedAt),
      receiptNumber: `RMV-2026-${String(index + 1).padStart(5, '0')}`,
      customerName: 'Lindsay Tredes',
      projectNumber: 'PRJ-2026-00095',
      type: TYPES[index % TYPES.length]!,
      description: 'Down Payment — Railings Project',
      method: index % 2 ? 'gcash' : 'cash',
      amount: 1000 + index,
    };
  });
}

const pdfData = (count: number, groupBy: 'day' | 'week' | 'month' | 'year' = 'day') => ({
  report: buildRevenueReport(rows(count), { dateFrom: '2026-12-01', dateTo: '2026-12-04', groupBy }),
  generatedBy: { name: 'Sean Patrick Reyes', role: 'Cashier' },
  generatedAt: new Date('2026-12-04T07:15:00Z'),
});

const pageCount = (pdf: Buffer) => (pdf.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length;

/** Text drawn on each page (in no set page order): react-pdf writes it as hex strings in TJ arrays inside compressed streams. */
function pageTexts(pdf: Buffer): string[] {
  const raw = pdf.toString('latin1');
  const pages: string[] = [];
  for (const match of raw.matchAll(/(?<!end)stream\r?\n/g)) {
    const start = match.index + match[0].length;
    let content: string;
    try {
      content = inflateSync(Buffer.from(raw.slice(start, raw.indexOf('endstream', start)), 'latin1')).toString('latin1');
    } catch {
      continue;
    }
    const text = [...content.matchAll(/\[(.*?)\] TJ/g)]
      .map(([, array]) => [...array!.matchAll(/<([0-9a-f]*)>/gi)].map(([, hex]) => Buffer.from(hex!, 'hex').toString('latin1')).join(''))
      .join('');
    if (/Page \d+ of \d+/.test(text)) pages.push(text);
  }
  return pages;
}

describe('Revenue Report PDF', () => {
  it('reads the RMV logo as a PNG data URI', async () => {
    await expect(loadReportLogo()).resolves.toMatch(/^data:image\/png;base64,iVBORw0KGgo/);
  });

  it('prints without the logo when the file is missing', async () => {
    await expect(loadReportLogo(new URL('./missing-revenue-logo.png', import.meta.url))).resolves.toBeNull();
    expect(warn).toHaveBeenCalled();
  });

  it.each(['day', 'week', 'month', 'year'] as const)('renders a one-page PDF grouped by %s, with the logo', async (groupBy) => {
    const pdf = await generateRevenueReportPdf(pdfData(4, groupBy));
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(pageCount(pdf)).toBe(1);
  }, 30_000);

  // 2026-12-08: newest period first, the current one marked To Date; Weekly (Sun to Sat) prints its P0 days,
  // the other intervals print only the days with payments.
  it('Weekly: newest day first, To Date, P0 days printed, "Sun to Sat" beside the dates', async () => {
    const author = { generatedBy: { name: 'Sean Patrick Reyes', role: 'Cashier' }, generatedAt: new Date('2026-12-05T07:00:00Z') };
    const report = buildRevenueReport(rows(2), { dateFrom: '2026-11-29', dateTo: '2026-12-05', groupBy: 'day', interval: 'week' }, undefined, { today: '2026-12-05' });
    // Seven day groups run onto a second page; pages come out in no set order, so put them in page order first.
    const pageNumber = (page: string) => Number(/Page (\d+) of/.exec(page)?.[1] ?? 0);
    const text = pageTexts(await generateRevenueReportPdf({ report, ...author })).sort((a, b) => pageNumber(a) - pageNumber(b)).join('');
    const order = ['Saturday, December 5, 2026 (To Date)', 'Wednesday, December 2, 2026', 'Sunday, November 29, 2026 Totals']
      .map((label) => text.indexOf(label));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(text).toContain('No verified payments.');
    expect(text).toContain('Sunday, November 29, 2026 Totals (0 payments)');
    expect(text).toContain('Date range: 11/29/2026 - 12/05/2026  |  Sun to Sat');
    expect(text).toContain('Grand Total - Weekly revenue (2 payments)');

    const monthly = buildRevenueReport(rows(2), { dateFrom: '2026-12-01', dateTo: '2026-12-05', groupBy: 'day', interval: 'month' }, undefined, { today: '2026-12-05' });
    const monthText = pageTexts(await generateRevenueReportPdf({ report: monthly, ...author })).join('');
    expect(monthText).not.toContain('No verified payments.');
    expect(monthText).not.toContain('Sun to Sat');
    expect(monthText).not.toContain('Saturday, December 5, 2026');
    expect(monthText).toContain('Grand Total - Month-to-date revenue (2 payments)');
  }, 30_000);

  it('Daily: groups by hour and shows the full-day range followed by the generation time', async () => {
    const now = new Date('2026-12-08T05:30:00.000Z'); // 1:30 PM Manila
    const hourRows = rows(1).map((row) => ({ ...row, receivedAt: '2026-12-08T00:15:00.000Z', day: '2026-12-08' })); // 8:15 AM
    const report = buildRevenueReport(hourRows, { dateFrom: '2026-12-08', dateTo: '2026-12-08', groupBy: 'hour', interval: 'day' }, undefined, { now });
    const text = pageTexts(await generateRevenueReportPdf({ report, generatedBy: { name: 'Sean Patrick Reyes', role: 'Cashier' }, generatedAt: now, logoSrc: null })).join('');
    expect(text).toContain('Date range: 12/08/2026, 12:00 AM - 11:59 PMGenerated: Dec 8, 2026, 1:30 PM');
    expect(text).toContain('Amounts in PHP  |  Verified payments only, by the date received');
    expect(text).not.toMatch(/Group By:|Revenue through/);
    expect(text).toContain('Tuesday, December 8, 2026, 8:00 AM - 8:59 AM Totals (1 payment)');
    expect(text).toContain('Grand Total - Daily revenue (1 payment)');
  }, 30_000);

  it('renders an empty range without the logo: the empty message, P0 Grand Total and the signature', async () => {
    const pdf = await generateRevenueReportPdf({ ...pdfData(0), logoSrc: null });
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(pageCount(pdf)).toBe(1);
    expect(pageTexts(pdf)[0]).toMatch(/No revenue for this date range\.Grand Total - Total revenue \(0 payments\)0\.000\.000\.00Prepared bySean Patrick ReyesCashier/);
  }, 30_000);

  // 2026-12-05: the dates covered and the time the PDF was made are two lines (a Nov 30 payment stays in November).
  // 2026-12-06: the header gives the dates only, with no range label ("Month to date", "Last 7 days").
  it('shows the coverage apart from the generation time, dates only with no range label', async () => {
    const author = { generatedBy: { name: 'Sean Patrick Reyes', role: 'Cashier' }, generatedAt: new Date('2026-12-05T07:00:00Z'), logoSrc: null };
    const nov30 = rows(1).map((row) => ({ ...row, receivedAt: '2026-11-30T15:59:59.000Z', day: '2026-11-30' }));
    const november = buildRevenueReport(nov30, { dateFrom: '2026-11-01', dateTo: '2026-11-30', groupBy: 'month' }, undefined, { today: '2026-12-05' });
    const [novPage] = pageTexts(await generateRevenueReportPdf({ report: november, ...author }));
    expect(novPage).toContain('Date range: 11/01/2026 - 11/30/2026Generated: Dec 5, 2026, 3:00 PM');
    expect(novPage).toContain('November 2026 Totals (1 payment)');
    expect(novPage).not.toContain('Month to date');

    const monthToDate = buildRevenueReport(rows(4), { dateFrom: '2026-12-01', dateTo: '2026-12-05', groupBy: 'day' }, undefined, { today: '2026-12-05' });
    const mtdPage = pageTexts(await generateRevenueReportPdf({ report: monthToDate, ...author })).join('');
    expect(mtdPage).toContain('Date range: 12/01/2026 - 12/05/2026Generated: Dec 5, 2026, 3:00 PM');
    // The Daily default on Dec 5 (the last 7 days) has no label either.
    const lastSevenDays = buildRevenueReport(rows(4), { dateFrom: '2026-11-29', dateTo: '2026-12-05', groupBy: 'day' }, undefined, { today: '2026-12-05' });
    const dailyPage = pageTexts(await generateRevenueReportPdf({ report: lastSevenDays, ...author })).join('');
    expect(dailyPage).toContain('Date range: 11/29/2026 - 12/05/2026Generated: Dec 5, 2026, 3:00 PM');
    for (const label of ['Month to date', 'Last 7 days']) expect(mtdPage + dailyPage).not.toContain(label);
  }, 30_000);

  it('continues on more pages for a long report', async () => {
    const pdf = await generateRevenueReportPdf({ ...pdfData(150), logoSrc: null });
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(pageCount(pdf)).toBeGreaterThan(2);
    const pages = pageTexts(pdf);
    expect(pages).toHaveLength(pageCount(pdf));
    for (const page of pages) {
      expect(page).not.toContain('Generated by');
      expect(page).not.toContain('Group By:');
      expect(page).toContain('Dec 4, 2026, 3:15 PMPage ');
      if (page.includes(`Page ${pages.length} of ${pages.length}`)) {
        expect(page).toMatch(/Grand Total - Total revenue \(150 payments\).*Prepared bySean Patrick ReyesCashier/);
      } else {
        expect(page).not.toContain('Prepared by');
        expect(page).not.toContain('Sean Patrick Reyes');
      }
    }
  }, 60_000);

  it('repeats the group title and column header on each page a group runs onto', async () => {
    // 150 payments in one group (December 2026) over several pages.
    const pdf = await generateRevenueReportPdf({ ...pdfData(150, 'month'), logoSrc: null });
    const pages = pageTexts(pdf);
    expect(pages).toHaveLength(pageCount(pdf));
    expect(pages.length).toBeGreaterThan(2);
    const columns = 'Project PaymentOcular FeeTotal Rev';
    const first = pages.find((text) => text.includes('Amounts in PHP'));
    const others = pages.filter((text) => text !== first);
    expect(first).not.toContain('Verified Payments');
    expect(first).toContain(columns);
    expect(first).not.toContain('December 2026 (continued)');
    for (const text of others) {
      expect(text).not.toContain('Verified Payments');
      expect(text).toContain(`December 2026 (continued)DateOR No.`);
      expect(text).toContain(columns);
    }
    expect(pages.filter((text) => text.includes('Grand Total - Total revenue (150 payments)'))).toHaveLength(1);
  }, 60_000);

  it('has no Shop Drawing or Revision Fee column: both count under Project Payment (2026-12-04, 2026-12-05)', async () => {
    const receivedAt = '2026-11-28T02:00:00.000Z';
    const base = { source: 'payment' as const, receivedAt, day: manilaDay(receivedAt), customerName: 'Lindsay Tredes', projectNumber: 'PRJ-2026-00095', method: 'gcash' };
    const report = buildRevenueReport([
      { ...base, id: 'p-design', receiptNumber: 'RMV-2026-00001', type: 'design_fee', description: 'Shop Drawing — Railings Project', amount: 1000 },
      { ...base, id: 'p-stage', receiptNumber: 'RMV-2026-00002', type: 'project_payment', description: 'Down Payment — Railings Project', amount: 5000 },
      { ...base, id: 'p-revision', receiptNumber: 'RMV-2026-00003', type: 'revision_fee', description: 'Revision Fee (Revision 4)', amount: 1000 },
    ], { dateFrom: '2026-11-01', dateTo: '2026-11-30', groupBy: 'month' });

    const [page] = pageTexts(await generateRevenueReportPdf({ report, generatedBy: { name: 'Sam Cruz', role: 'Admin' }, generatedAt: new Date('2026-12-04T07:15:00Z'), logoSrc: null }));
    expect(page).toContain('Prepared bySam CruzAdmin');

    expect(page).toContain('DateOR No.CustomerProject IDPayment ForMethodProject PaymentOcular FeeTotal Rev');
    expect(page).not.toContain('Shop DrawingRevision Fee');
    expect(page).not.toContain('Project PaymentRevision Fee');
    // Each row keeps its own text and puts the amount in Project Payment, Ocular Fee 0, Total.
    // (The em dash reads back as another character from the PDF stream.)
    expect(page).toMatch(/Shop Drawing.{1,3}Railings ProjectGCash1,000\.000\.001,000\.00/);
    expect(page).toContain('Revision Fee (Revision 4)GCash1,000.000.001,000.00');
    // Totals: Project Payment = 5,000 + 1,000 (old Shop Drawing) + 1,000 (revision); the columns add up to Total Rev.
    expect(page).toContain('November 2026 Totals (3 payments)7,000.000.007,000.00');
  }, 30_000);
});
