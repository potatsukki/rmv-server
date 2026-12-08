import React from 'react';
import { Document, Image, Page, StyleSheet, Text, View, type Styles } from '@react-pdf/renderer';
import { formatInTimeZone } from 'date-fns-tz';
import {
  GROUP_BY_LABELS, REVENUE_WEEK_LABEL, formatMethod, formatReportDay, formatReportRange, revenueCutoffTime, revenueTotalLabel,
  type RevenueGroup, type RevenueReport, type RevenueRow, type RevenueTotals,
} from '../modules/reports/revenue-report.js';
import type { TransactionType } from '../modules/payments/transactions.service.js';
import type { RevenueReportAuthor } from '../modules/reports/revenue-report.service.js';

/**
 * Revenue Report PDF (2026-12-04), laid out like the user's sample: title, date range and Group By on
 * the left, the logo on the right, then per group a bold header, the
 * column headers, the rows and a "... Totals" line. A4 landscape. ASCII text only, because the
 * built-in Helvetica has no peso sign; amounts are in PHP.
 */

const TZ = 'Asia/Manila';

export interface RevenueReportPdfData {
  report: RevenueReport;
  generatedBy: RevenueReportAuthor;
  generatedAt: Date;
  /** data: URI of the RMV logo; the report prints without it when missing. */
  logoSrc?: string | null;
}

/**
 * Amount columns. No Shop Drawing column since 2026-12-04: since Dec 2 the shop drawing is billed in
 * the project costing and paid with the project payments, so older separate Shop Drawing payments
 * are counted under Project Payment (their Payment For still says "Shop Drawing — …"). No Revision
 * Fee column since 2026-12-05: revision fees count under Project Payment too.
 */
const AMOUNT_COLUMNS: Array<{ key: string; label: string; types: TransactionType[]; width: number }> = [
  { key: 'project_payment', label: 'Project Payment', types: ['project_payment', 'design_fee', 'revision_fee'], width: 80 },
  { key: 'ocular_fee', label: 'Ocular Fee', types: ['ocular_fee'], width: 74 },
];
const columnTotal = (column: (typeof AMOUNT_COLUMNS)[number], totals: RevenueTotals) =>
  column.types.reduce((cents, type) => cents + Math.round((totals.byType[type] ?? 0) * 100), 0) / 100;
const TOTAL_WIDTH = 80;
// The 785 pt table fits the printable width of landscape A4. Descriptions and names wrap within their columns.
const TEXT_COLUMNS = [
  { label: 'Date', width: 53 },
  { label: 'OR No.', width: 70 },
  { label: 'Customer', width: 113 },
  { label: 'Project ID', width: 86 },
  { label: 'Payment For', width: 164 },
  { label: 'Method', width: 65 },
];
const TEXT_WIDTH = TEXT_COLUMNS.reduce((sum, column) => sum + column.width, 0);

const money = (value: number) => value.toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const plural = (count: number) => `${count} ${count === 1 ? 'payment' : 'payments'}`;
// Wrap names and descriptions between words only ("Railings", not "Rail-ings"). Set per Text, so receipts and contracts keep theirs.
const wholeWords = (word: string) => [word];

const s = StyleSheet.create({
  page: { paddingTop: 30, paddingBottom: 40, paddingHorizontal: 28, fontFamily: 'Helvetica', fontSize: 8.25, color: '#111' },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 10 },
  title: { fontSize: 20, fontFamily: 'Helvetica-Bold', marginBottom: 4 },
  meta: { fontSize: 11, marginBottom: 1.5 },
  metaMuted: { fontSize: 8, color: '#555', marginTop: 3 },
  brand: { alignItems: 'center', width: 144 },
  // rmv-report-logo.png is 800 x 307 (RMV + "STAINLESS STEEL FABRICATION"); keep that shape.
  logo: { width: 132, height: 50.655 },
  address: { fontSize: 8, marginTop: 3, textAlign: 'center' },
  groupTitle: { fontSize: 10, fontFamily: 'Helvetica-Bold', textDecoration: 'underline', marginTop: 9, marginBottom: 4 },
  columnHeader: { flexDirection: 'row', borderBottomWidth: 0.8, borderBottomColor: '#222', paddingVertical: 3, backgroundColor: '#f3f3f3' },
  headCell: { fontFamily: 'Helvetica-Bold', fontSize: 8.25, paddingHorizontal: 4 },
  row: { flexDirection: 'row', paddingVertical: 3, borderBottomWidth: 0.3, borderBottomColor: '#e2e2e2' },
  cell: { paddingHorizontal: 4 },
  muted: { color: '#8a8a8a' },
  small: { fontSize: 7, color: '#555' },
  right: { textAlign: 'right' },
  totalsRow: { flexDirection: 'row', borderTopWidth: 0.9, borderTopColor: '#222', paddingVertical: 3, marginTop: 1 },
  bold: { fontFamily: 'Helvetica-Bold' },
  grandRow: { flexDirection: 'row', borderTopWidth: 1.6, borderTopColor: '#111', paddingVertical: 4, marginTop: 12, backgroundColor: '#efefef' },
  empty: { fontSize: 9, color: '#555', textAlign: 'center', paddingVertical: 14 },
  note: { fontSize: 7.5, color: '#555', marginTop: 6 },
  noPayments: { fontSize: 8, color: '#666', paddingHorizontal: 4, paddingVertical: 2 },
  signature: { marginTop: 30, marginLeft: 7, width: 172 },
  preparedBy: { fontFamily: 'Helvetica-Bold', fontSize: 9.5 },
  signerName: {
    marginTop: 30, borderTopWidth: 0.7, borderTopColor: '#222', paddingTop: 3,
    fontFamily: 'Helvetica-Bold', fontSize: 10, textAlign: 'center',
  },
  signerRole: { marginTop: 2, fontSize: 8, color: '#555', textAlign: 'center' },
  running: { position: 'absolute', top: 13, left: 28, right: 28, fontSize: 7, color: '#666' },
  footer: {
    position: 'absolute', bottom: 16, left: 28, right: 28, flexDirection: 'row', justifyContent: 'space-between',
    borderTopWidth: 0.5, borderTopColor: '#bbb', paddingTop: 4, fontSize: 7, color: '#555',
  },
});

function ColumnHeader() {
  return (
    <View style={s.columnHeader}>
      {TEXT_COLUMNS.map((column) => <Text key={column.label} style={[s.headCell, { width: column.width }]}>{column.label}</Text>)}
      {AMOUNT_COLUMNS.map((column) => <Text key={column.key} style={[s.headCell, s.right, { width: column.width }]}>{column.label}</Text>)}
      <Text style={[s.headCell, s.right, { width: TOTAL_WIDTH }]}>Total Rev</Text>
    </View>
  );
}

function Row({ row }: { row: RevenueRow }) {
  return (
    <View style={s.row} wrap={false}>
      <View style={[s.cell, { width: TEXT_COLUMNS[0]!.width }]}>
        <Text>{formatInTimeZone(new Date(row.receivedAt), TZ, 'MM/dd/yyyy')}</Text>
        <Text style={s.small}>{formatInTimeZone(new Date(row.receivedAt), TZ, 'h:mm a')}</Text>
      </View>
      <Text style={[s.cell, { width: TEXT_COLUMNS[1]!.width }]}>{row.receiptNumber || '-'}</Text>
      <Text style={[s.cell, { width: TEXT_COLUMNS[2]!.width }]} hyphenationCallback={wholeWords}>{row.customerName}</Text>
      <Text style={[s.cell, { width: TEXT_COLUMNS[3]!.width }]}>{row.projectNumber || row.appointmentNumber || '-'}</Text>
      <Text style={[s.cell, { width: TEXT_COLUMNS[4]!.width }]} hyphenationCallback={wholeWords}>{row.description}</Text>
      <Text style={[s.cell, { width: TEXT_COLUMNS[5]!.width }]} hyphenationCallback={wholeWords}>{formatMethod(row.method)}</Text>
      {AMOUNT_COLUMNS.map((column) => {
        const inColumn = column.types.includes(row.type);
        return (
          <Text key={column.key} style={[s.cell, s.right, { width: column.width }, inColumn ? {} : s.muted]}>
            {money(inColumn ? row.amount : 0)}
          </Text>
        );
      })}
      <Text style={[s.cell, s.right, s.bold, { width: TOTAL_WIDTH }]}>{money(row.amount)}</Text>
    </View>
  );
}

function TotalsRow({ label, totals, style }: { label: string; totals: RevenueTotals; style: Styles[string] }) {
  return (
    <View style={style} wrap={false}>
      <Text style={[s.cell, s.bold, s.right, { width: TEXT_WIDTH, paddingRight: 8 }]}>{label}</Text>
      {AMOUNT_COLUMNS.map((column) => (
        <Text key={column.key} style={[s.cell, s.bold, s.right, { width: column.width }]}>{money(columnTotal(column, totals))}</Text>
      ))}
      <Text style={[s.cell, s.bold, s.right, { width: TOTAL_WIDTH }]}>{money(totals.revenue)}</Text>
    </View>
  );
}

/**
 * One group: its title, column header, rows and Totals. The title and header keep the first row, and the
 * last row keeps the Totals (and, for the last group, the Grand Total), so none sits alone on a page.
 * When the rows run onto more pages, each of those pages repeats "<group> (continued)" and the header.
 */
function GroupSection({ group, startPages, trailing }: { group: RevenueGroup; startPages: Map<string, number>; trailing?: React.ReactNode }) {
  const [first, ...rest] = group.rows;
  const last = rest.at(-1);
  // The current day/week/month/year is still running (2026-12-05).
  const label = group.toDate ? `${group.label} (To Date)` : group.label;
  const totals = <TotalsRow label={`${label} Totals (${plural(group.totals.count)})`} totals={group.totals} style={s.totalsRow} />;
  return (
    <View>
      <View wrap={false}>
        <Text
          style={s.groupTitle}
          // Called again for each page while the PDF is paged; the last call is the page the group starts on.
          render={({ pageNumber }) => {
            startPages.set(group.key, pageNumber);
            return label;
          }}
        />
        {/* A period without payments (listed with P0) has no rows, so no column header either. */}
        {first ? <ColumnHeader /> : <Text style={s.noPayments}>No verified payments.</Text>}
        {first ? <Row row={first} /> : null}
        {last ? null : totals}
        {last ? null : trailing}
      </View>
      {/* A fixed child is copied onto every page the group runs onto; it shows only after the first. */}
      <View
        fixed
        render={({ pageNumber }) => (pageNumber > (startPages.get(group.key) ?? pageNumber) ? (
          <View>
            <Text style={s.groupTitle}>{label} (continued)</Text>
            <ColumnHeader />
          </View>
        ) : null)}
      />
      {rest.slice(0, -1).map((row) => <Row key={`${row.source}-${row.id}`} row={row} />)}
      {last ? (
        <View wrap={false}>
          <Row row={last} />
          {totals}
          {trailing}
        </View>
      ) : null}
    </View>
  );
}

export function RevenueReportDocument({ data }: { data: RevenueReportPdfData }) {
  const { report } = data;
  // One day = "12/08/2026, 12:00 AM - 11:59 PM"; Weekly adds "Sun to Sat" (2026-12-08).
  const range = `${formatReportRange(report.dateFrom, report.dateTo)}${report.interval === 'week' ? `  |  ${REVENUE_WEEK_LABEL}` : ''}`;
  const groupBy = GROUP_BY_LABELS[report.groupBy];
  const totalLabel = revenueTotalLabel(report.interval, report.dateTo);
  const cutoffTime = revenueCutoffTime(report);
  const through = cutoffTime ? `Revenue through ${cutoffTime} (PHT)` : null;
  const generatedAt = formatInTimeZone(data.generatedAt, TZ, 'MMM d, yyyy, h:mm a');
  // Page each group starts on, filled in while the PDF is paged (see GroupSection).
  const startPages = new Map<string, number>();
  const newestFirst = [...report.groups].reverse();
  const reportEnd = (
    <View wrap={false}>
      <TotalsRow label={`Grand Total - ${totalLabel} (${plural(report.totals.count)})`} totals={report.totals} style={s.grandRow} />
      {report.rowLimitReached ? (
        <Text style={s.note}>
          Showing the latest {report.rowCount.toLocaleString('en-PH')} of {report.totals.count.toLocaleString('en-PH')} payments. The totals include every payment.
        </Text>
      ) : null}
      <View style={s.signature}>
        <Text style={s.preparedBy}>Prepared by</Text>
        <Text style={s.signerName} hyphenationCallback={wholeWords}>{data.generatedBy.name}</Text>
        {data.generatedBy.role ? <Text style={s.signerRole}>{data.generatedBy.role}</Text> : null}
      </View>
    </View>
  );

  return (
    <Document title={`Revenue Report ${range}`} author="RMV Stainless Steel Fabrication" subject="Revenue Report">
      <Page size="A4" orientation="landscape" style={s.page}>
        <Text
          style={s.running}
          fixed
          render={({ pageNumber }) => (pageNumber > 1 ? `Revenue Report  |  Date range: ${range}  |  Group By: ${groupBy}  (continued)` : '')}
        />

        <View style={s.header}>
          <View>
            <Text style={s.title}>Revenue Report</Text>
            <Text style={s.meta}>Date range: {range}</Text>
            <Text style={s.meta}>Group By: {groupBy}</Text>
            {/* A report that ends today counts payments up to the moment it was made (2026-12-08). */}
            {through ? <Text style={s.meta}>{through}</Text> : null}
            {/* When the PDF was made, apart from the dates it covers (a Nov 1-30 report saved on Dec 5). */}
            <Text style={s.metaMuted}>Generated: {generatedAt}</Text>
            <Text style={s.metaMuted}>Amounts in PHP  |  Verified payments only, by the date received</Text>
          </View>
          <View style={s.brand}>
            {data.logoSrc ? <Image src={data.logoSrc} style={s.logo} /> : null}
            <Text style={s.address}>BIR Village, Novaliches, Quezon City</Text>
          </View>
        </View>

        {report.groups.length === 0 ? (
          <>
            <Text style={s.empty}>No revenue for this date range.</Text>
            {reportEnd}
          </>
        ) : null}

        {/* Newest period first (2026-12-05); the report keeps them oldest first for the graph. */}
        {newestFirst.map((group, index) => (
          <GroupSection
            key={group.key}
            group={group}
            startPages={startPages}
            trailing={index === newestFirst.length - 1 ? reportEnd : undefined}
          />
        ))}

        <View style={s.footer} fixed>
          <Text>{generatedAt}</Text>
          <Text render={({ pageNumber, totalPages }) => `Page ${pageNumber} of ${totalPages}`} />
        </View>
      </Page>
    </Document>
  );
}
