import { Role } from '../../utils/constants.js';
import { emitRoleEvent } from '../notifications/socket.service.js';

/** Socket event: a payment plan stage changed group (plan chosen or changed, stage now due, project cancelled). */
export const PAYMENT_STAGES_UPDATED_EVENT = 'reports:payment-stages-updated';

/** The Payment Stages chart and the Amounts Receivable card are Cashier + Admin only. */
const PAYMENT_STAGE_VIEWER_ROLES = [Role.CASHIER, Role.ADMIN];

/**
 * Realtime, no browser refresh (2026-12-04). Quiet event (no toast): open Reports pages reload the
 * Payment Stages chart and the Amounts Receivable card. Payment submit/verify/decline and cash
 * already send `payments:queue-updated` / `cash:updated`; this covers the plan and due-date changes.
 * A missed push never fails the change: the chart also re-checks every 30 s.
 */
export function emitPaymentStagesUpdated(reason: string, projectId?: unknown) {
  try {
    const payload = { reason, ...(projectId ? { projectId: String(projectId) } : {}) };
    for (const role of PAYMENT_STAGE_VIEWER_ROLES) emitRoleEvent(role, PAYMENT_STAGES_UPDATED_EVENT, payload);
  } catch {
    // The chart still refreshes on its 30 s poll and when the socket reconnects.
  }
}
