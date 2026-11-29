import { CashCollection, CashDiscrepancy } from '../../models/index.js';
import { CashCollectionStatus, Role } from '../../utils/constants.js';

/** Sales staff see only the cash they collected; the cashier and admin see every collection. */
export function cashCollectionScope(actorId: string, actorRoles: readonly string[]): Record<string, unknown> {
  const salesOnly = actorRoles.includes(Role.SALES_STAFF)
    && !actorRoles.some((r) => r === Role.ADMIN || r === Role.CASHIER);
  return salesOnly ? { salesStaffId: actorId } : {};
}

/**
 * Dashboard "Cash to Receive" (cashier/admin) and "Pending Turnover" (sales staff): ocular and design
 * fee collections the cashier has not received yet. Counts records, with the same scope and status as
 * Cash Flow's "To Receive" filter, so the card always equals that list's total.
 */
export function countCashToReceive(actorId: string, actorRoles: readonly string[]) {
  return CashCollection.countDocuments({
    ...cashCollectionScope(actorId, actorRoles),
    status: CashCollectionStatus.COLLECTED,
  }).exec();
}

/**
 * Admin dashboard "Discrepancies to Review": turnovers where the cashier received a different amount
 * and no admin has resolved it yet. Same filter as Cash Flow's Unresolved discrepancies.
 */
export function countUnresolvedDiscrepancies() {
  return CashDiscrepancy.countDocuments({ resolved: false }).exec();
}
