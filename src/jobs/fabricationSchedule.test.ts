import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const assign = vi.hoisted(() => vi.fn());
vi.mock('../modules/projects/fabrication-auto-assign.js', () => ({ autoAssignWaitingFabricationProjects: assign }));
vi.mock('../utils/logger.js', () => ({ logger: { error: vi.fn() } }));
import { startFabricationSchedule } from './fabricationSchedule.js';

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-18T15:59:29Z')); assign.mockReset().mockResolvedValue(0); });
afterEach(() => vi.useRealTimers());

describe('fabrication deadline clock sweep', () => {
  it('runs at boot and on the clock, then stops on shutdown', async () => {
    const stop = await startFabricationSchedule();
    expect(assign).toHaveBeenCalledWith('startup');
    await vi.advanceTimersByTimeAsync(61_000);
    expect(assign).toHaveBeenCalledTimes(3);
    expect(assign).toHaveBeenLastCalledWith('deadline_sweep');
    stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(assign).toHaveBeenCalledTimes(3);
  });

  it('does not overlap a slow boot sweep and resumes after a failed run', async () => {
    let finish!: () => void;
    assign.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    const startup = startFabricationSchedule();
    await vi.advanceTimersByTimeAsync(61_000);
    expect(assign).toHaveBeenCalledTimes(1);
    finish();
    const stop = await startup;
    assign.mockRejectedValueOnce(new Error('database temporarily unavailable'));
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(assign).toHaveBeenCalledTimes(3);
    stop();
  });
});
