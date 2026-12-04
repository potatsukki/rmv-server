import { beforeEach, describe, expect, it, vi } from 'vitest';

const { emitRoleEvent } = vi.hoisted(() => ({ emitRoleEvent: vi.fn() }));
vi.mock('../notifications/socket.service.js', () => ({ emitRoleEvent }));

import { PAYMENT_STAGES_UPDATED_EVENT, emitPaymentStagesUpdated } from './payment-stages-realtime.js';

describe('emitPaymentStagesUpdated (2026-12-04)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('reaches only the cashier and admin rooms, with no toast-worthy payload', () => {
    emitPaymentStagesUpdated('payment_stage_activated', { toString: () => 'project-1' });

    expect(PAYMENT_STAGES_UPDATED_EVENT).toBe('reports:payment-stages-updated');
    expect(emitRoleEvent.mock.calls).toEqual([
      ['cashier', 'reports:payment-stages-updated', { reason: 'payment_stage_activated', projectId: 'project-1' }],
      ['admin', 'reports:payment-stages-updated', { reason: 'payment_stage_activated', projectId: 'project-1' }],
    ]);
  });

  it('never fails the change that triggered it', () => {
    emitRoleEvent.mockImplementation(() => { throw new Error('socket down'); });

    expect(() => emitPaymentStagesUpdated('project_cancelled', 'project-1')).not.toThrow();
  });
});
