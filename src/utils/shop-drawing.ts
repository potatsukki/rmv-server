/**
 * The fixed costing row shown as "Shop Drawing" (QA #8, 2026-12-03). Older quotations call it
 * "Design Fee (Layout & Blueprint)"; both match. Internal names (design_fee_amount, designFee) stay.
 */
export const SHOP_DRAWING_ROW_PATTERN = /^(design\s+fee|shop\s+drawing)\b/i;
