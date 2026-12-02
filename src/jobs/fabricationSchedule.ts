import { autoAssignWaitingFabricationProjects } from '../modules/projects/fabrication-auto-assign.js';
import { logger } from '../utils/logger.js';
import { scheduleEveryMinute } from './minuteSchedule.js';

/** Reuses the paid-reservation/FIFO assignment path at boot and on clock changes. No overlap. */
export async function startFabricationSchedule(): Promise<() => void> {
  let running = false;
  let stopped = false;
  const run = async (trigger: string) => {
    if (running || stopped) return;
    running = true;
    try {
      await autoAssignWaitingFabricationProjects(trigger);
    } catch (error) {
      logger.error('Fabrication deadline sweep failed:', error);
    } finally {
      running = false;
    }
  };
  await run('startup');
  const stop = scheduleEveryMinute(() => run('deadline_sweep'), 30_000);
  return () => { stopped = true; stop(); };
}
