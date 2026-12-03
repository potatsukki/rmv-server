import { describe, expect, it, vi } from 'vitest';
import type { IPaymentPlan } from '../models/Payment.js';
const { findOne, query } = vi.hoisted(() => {
  const query = { sort: vi.fn(), select: vi.fn(), lean: vi.fn() };
  return { findOne: vi.fn(), query };
});
vi.mock('../models/Blueprint.js', () => ({ Blueprint: { findOne } }));
vi.mock('../utils/logger.js', () => ({ logger: { error: vi.fn() } }));
import { buildReceiptCosting, getReceiptCosting } from './receipt-costing.js';

const plan = { projectId: 'project-1', totalAmount: 9500, baseAmount: 10000, designFeeCredit: 1000, ocularFeeCredit: 0, surchargePercent: 0 } as unknown as IPaymentPlan;
const quotation = { total: 10000, discount: 500, fees: 1500, lineItems: [
  { label: 'Stainless railings', quantity: 3, materials: 2000, labor: 1000, amount: 9000 },
] };

describe('receipt costing reconciliation', () => {
  it('prints the design work inside the approved costing total instead of adding a separate fee', () => {
    const result = buildReceiptCosting({ total: 21000, lineItems: [
      { label: 'Stainless railing', quantity: 1, materials: 20000, labor: 0, amount: 20000 },
      { label: 'Design Fee (Layout & Blueprint)', quantity: 1, materials: 1000, labor: 0, amount: 1000 },
    ] }, { ...plan, baseAmount: 21000, totalAmount: 21000, designFeeCredit: 0 }, 1)!;
    expect(result.rows.map((row) => [row.label, row.amount])).toEqual([['Stainless railing', 20000], ['Shop Drawing', 1000]]); // the older row label prints as Shop Drawing (QA #8)
    expect(result).toMatchObject({ quotationTotal: 21000, planTotal: 21000, adjustments: [] });
  });
  it('uses extended materials/labor once and deducts discount and fee credit before surcharge', () => {
    const result = buildReceiptCosting(quotation, { ...plan, totalAmount: 9450, surchargePercent: 5 }, 2)!;
    expect(result.rows).toEqual([
      { label: 'Stainless railings', quantity: 3, materials: 6000, labor: 3000, amount: 9000 },
      { label: 'Other Fees', amount: 1500 },
    ]);
    expect(result).toMatchObject({ subtotal: 10500, discount: 500, quotationTotal: 10000, planTotal: 9450,
      adjustments: [{ label: 'Shop Drawing Already Paid (Credit)', amount: -1000 }, { label: 'Installment Surcharge (5%)', amount: 450 }] });
  });
  it('credits design and ocular fees once, without treating them as new charges', () => {
    const result = buildReceiptCosting(quotation, { ...plan, ocularFeeCredit: 500, totalAmount: 8500 }, 1)!;
    expect(result.adjustments.map(row => row.amount)).toEqual([-1000, -500]);
    expect(result.planTotal).toBe(8500);
  });
  it('omits mismatching plan totals and inconsistent line item prices', () => {
    expect(buildReceiptCosting(quotation, plan, 1)).toBeUndefined();
    expect(buildReceiptCosting({ ...quotation, lineItems: [{ ...quotation.lineItems[0]!, amount: 3000 }] }, { ...plan, totalAmount: 9000 }, 1)).toBeUndefined();
    expect(buildReceiptCosting(quotation, { ...plan, totalAmount: 9000, baseAmount: 11000 }, 1)).toBeUndefined();
  });
  it('does not expose internal estimates or markup when public item prices are unavailable', () => {
    const result = buildReceiptCosting({ total: 10000, internalCosts: { estimatedMaterials: 3000, fabricationWork: 2000, markupProfit: 5000, finishingPolishing: 0, installation: 0, deliveryMobilization: 0, overheadMisc: 0 } }, { ...plan, totalAmount: 9000 }, 1)!;
    expect(result.rows).toEqual([{ label: 'Approved Project Package', amount: 10000 }]);
    expect(JSON.stringify(result)).not.toMatch(/markup|internalCosts|3000|5000/);
  });
  it('supports legacy public category totals and does not add delivery twice', () => {
    const result = buildReceiptCosting({ total: 10000, materials: 6000, labor: 3000, fees: 1000, deliveryFee: { amount: 1000 } as never }, { ...plan, totalAmount: 9000 }, 1)!;
    expect(result.rows).toEqual([{ label: 'Materials', amount: 6000 }, { label: 'Labor', amount: 3000 }, { label: 'Delivery / Mobilization Fee', amount: 1000 }]);
  });
  it.each([NaN, Infinity, -1])('omits invalid financial amounts: %s', (total) => {
    expect(buildReceiptCosting({ ...quotation, total }, plan, 1)).toBeUndefined();
  });
  it('queries only approved costing in the payment plan item scope and excludes internal fields', async () => {
    findOne.mockReturnValue(query); query.sort.mockReturnValue(query); query.select.mockReturnValue(query);
    query.lean.mockResolvedValue({ version: 2, quotation });
    await getReceiptCosting({ ...plan, totalAmount: 9000, projectItemId: 'item-1' as never });
    expect(findOne).toHaveBeenLastCalledWith({ projectId: 'project-1', projectItemId: 'item-1', status: 'approved', costingApproved: true });
    expect(query.select.mock.calls[0]![0]).not.toContain('internalCosts');
    await getReceiptCosting({ ...plan, totalAmount: 9000 });
    expect(findOne).toHaveBeenLastCalledWith(expect.objectContaining({ projectItemId: { $exists: false } }));
  });
  it('leaves legacy receipts usable when costing is missing or its lookup fails', async () => {
    findOne.mockReturnValue(query); query.sort.mockReturnValue(query); query.select.mockReturnValue(query);
    query.lean.mockResolvedValue(null);
    await expect(getReceiptCosting(plan)).resolves.toBeUndefined();
    query.lean.mockRejectedValue(new Error('Database unavailable'));
    await expect(getReceiptCosting(plan)).resolves.toBeUndefined();
  });
});
