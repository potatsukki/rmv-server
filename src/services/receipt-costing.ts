import { Blueprint } from '../models/Blueprint.js';
import type { IBlueprint } from '../models/Blueprint.js';
import type { IPaymentPlan } from '../models/Payment.js';
import { logger } from '../utils/logger.js';
import { SHOP_DRAWING_ROW_PATTERN } from '../utils/shop-drawing.js';

export interface ReceiptCosting {
  version: number;
  rows: { label: string; quantity?: number; materials?: number; labor?: number; amount: number }[];
  subtotal: number;
  discount: number;
  quotationTotal: number;
  adjustments: { label: string; amount: number }[];
  planTotal: number;
}

type Plan = Pick<IPaymentPlan, 'projectId' | 'projectItemId' | 'totalAmount' | 'baseAmount' | 'designFeeCredit' | 'ocularFeeCredit' | 'surchargePercent'>;
const cents = (value: number) => Math.round(value * 100);
const validMoney = (value: number) => Number.isFinite(value) && value >= 0;

/** Only customer-facing prices; never copy internal estimates, notes or markup into a receipt. */
export function buildReceiptCosting(
  quotation: NonNullable<IBlueprint['quotation']>, plan: Plan, version: number,
): ReceiptCosting | undefined {
  const { total } = quotation;
  const designCredit = plan.designFeeCredit ?? 0;
  const ocularCredit = plan.ocularFeeCredit ?? 0;
  if (![total, plan.totalAmount, designCredit, ocularCredit, plan.surchargePercent ?? 0].every(validMoney)) return;
  if (plan.baseAmount !== undefined && cents(plan.baseAmount) !== cents(total)) return;

  const rows: ReceiptCosting['rows'] = [];
  const items = quotation.lineItems ?? [];
  for (const item of items) {
    if (!item.label.trim() || !Number.isFinite(item.quantity) || item.quantity < 1
      || ![item.materials, item.labor, item.amount].every(validMoney)) return;
    const materials = cents(item.materials * item.quantity);
    const labor = cents(item.labor * item.quantity);
    if (Math.abs(materials + labor - cents(item.amount)) > 1) return;
    // Older quotations call the fixed row "Design Fee (Layout & Blueprint)"; it prints as "Shop Drawing" (QA #8).
    const label = SHOP_DRAWING_ROW_PATTERN.test(item.label.trim()) ? 'Shop Drawing' : item.label;
    rows.push({ label, quantity: item.quantity, materials: materials / 100, labor: labor / 100, amount: item.amount });
  }
  if (!items.length && quotation.materials !== undefined && quotation.labor !== undefined) {
    if (![quotation.materials, quotation.labor].every(validMoney)) return;
    rows.push({ label: 'Materials', amount: quotation.materials }, { label: 'Labor', amount: quotation.labor });
  }
  const fees = quotation.fees ?? quotation.deliveryFee?.amount ?? 0;
  const discount = quotation.discount ?? 0;
  if (![fees, discount].every(validMoney)) return;
  if (rows.length) {
    if (fees > 0) rows.push({ label: quotation.deliveryFee ? 'Delivery / Mobilization Fee' : 'Other Fees', amount: fees });
  } else {
    // Newer quotations may contain only private estimates. Display their agreed package price.
    // Do not invent a materials/labor split or expose the private estimate as a billed price.
    if (cents(fees) > cents(total) + cents(discount)) return;
    rows.push({ label: 'Approved Project Package', amount: (cents(total) + cents(discount) - cents(fees)) / 100 });
    if (fees > 0) rows.push({ label: quotation.deliveryFee ? 'Delivery / Mobilization Fee' : 'Other Fees', amount: fees });
  }
  const subtotal = rows.reduce((sum, row) => sum + cents(row.amount), 0);
  if (subtotal - cents(discount) !== cents(total)) return;
  if (cents(designCredit) + cents(ocularCredit) > cents(total)) return;
  const net = cents(total) - cents(designCredit) - cents(ocularCredit);
  const expectedTotal = Math.round(net * (1 + (plan.surchargePercent ?? 0) / 100));
  if (Math.abs(expectedTotal - cents(plan.totalAmount)) > 1) return;

  const adjustments: ReceiptCosting['adjustments'] = [];
  if (designCredit) adjustments.push({ label: 'Shop Drawing Already Paid (Credit)', amount: -designCredit });
  if (ocularCredit) adjustments.push({ label: 'Ocular Fee Already Paid (Credit)', amount: -ocularCredit });
  const surcharge = cents(plan.totalAmount) - net;
  if (surcharge > 0) adjustments.push({ label: `Installment Surcharge (${plan.surchargePercent}%)`, amount: surcharge / 100 });
  return { version, rows, subtotal: subtotal / 100, discount, quotationTotal: total, adjustments, planTotal: plan.totalAmount };
}

/** Item-scoped latest approved quotation; mismatch/failure leaves the payment receipt usable. */
export async function getReceiptCosting(plan: Plan): Promise<ReceiptCosting | undefined> {
  try {
    const blueprint = await Blueprint.findOne({
      projectId: plan.projectId,
      projectItemId: plan.projectItemId ?? { $exists: false },
      status: 'approved', costingApproved: true,
    }).sort({ version: -1 }).select('version quotation.total quotation.materials quotation.labor quotation.fees quotation.deliveryFee.amount quotation.discount quotation.lineItems').lean();
    return blueprint?.quotation ? buildReceiptCosting(blueprint.quotation, plan, blueprint.version) : undefined;
  } catch (error) {
    logger.error('Receipt costing unavailable; retaining payment summary', { projectId: plan.projectId.toString(), error });
    return undefined;
  }
}
