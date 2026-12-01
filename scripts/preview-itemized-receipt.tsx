// Local sample only: no database, upload, mail or external images.
import React from 'react';
import { renderToBuffer } from '@react-pdf/renderer';
import { mkdir, writeFile } from 'node:fs/promises';
import { ReceiptDocument } from '../src/services/receipt.document.js';
import type { ReceiptData } from '../src/services/receipt.service.js';

const output = new URL('../../output/receipts/', import.meta.url);
await mkdir(output, { recursive: true });
const data: ReceiptData = {
  preview: true,
  receiptNumber: 'SAMPLE-2026-0001',
  customerName: 'Sample Customer', customerEmail: 'customer@example.test',
  projectTitle: 'Sample Railings and Gate Project', stageName: 'Full Payment',
  amountPaid: 50000, paymentMethod: 'gcash', referenceNumber: 'SAMPLE-REF-001',
  creditApplied: 0, excessCredit: 0,
  verifiedByName: 'Sample Cashier', verifiedAt: new Date('2026-12-01T10:00:00Z'),
  totalProjectCost: 50000, totalPaid: 50000, totalOutstanding: 0,
  costing: {
    version: 2,
    rows: [
      { label: 'Stainless Steel Railings', quantity: 2, materials: 20000, labor: 8000, amount: 28000 },
      { label: 'Stainless Steel Gate', quantity: 1, materials: 12000, labor: 6000, amount: 18000 },
      { label: 'Delivery / Mobilization Fee', amount: 5000 },
    ],
    subtotal: 51000, discount: 1000, quotationTotal: 50000, adjustments: [], planTotal: 50000,
  },
};
await writeFile(new URL('RMV_Itemized_Receipt_Sample.pdf', output), await renderToBuffer(<ReceiptDocument data={data} />));

// Stress pagination with realistic long descriptions and many line items.
const longRows = Array.from({ length: 45 }, (_, i) => ({
  label: `Sample railing section ${i + 1}: stainless steel fabrication, site installation and finishing`,
  quantity: 2, materials: 2000, labor: 1000, amount: 3000,
}));
const longData: ReceiptData = { ...data, amountPaid: 135000, totalProjectCost: 135000, totalPaid: 135000,
  costing: { ...data.costing!, rows: longRows, subtotal: 135000, discount: 0, quotationTotal: 135000, planTotal: 135000 } };
await writeFile(new URL('RMV_Itemized_Receipt_Pagination_QA.pdf', output), await renderToBuffer(<ReceiptDocument data={longData} />));
console.log('Rendered sample receipt and pagination QA PDF. No emails sent.');
