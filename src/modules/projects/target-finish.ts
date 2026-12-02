import type { Types } from 'mongoose';
import { Blueprint } from '../../models/Blueprint.js';
import { logger } from '../../utils/logger.js';

const MANILA_DATE = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Manila',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/**
 * The date `days` working days after `start`, counting Monday to Saturday on the Manila
 * calendar (Sundays are skipped; day 1 is the next working day). Returned at 5:00 PM Manila.
 */
export function addWorkingDays(start: Date, days: number): Date {
  const [year, month, day] = MANILA_DATE.format(start).split('-').map(Number) as [number, number, number];
  const cursor = new Date(Date.UTC(year, month - 1, day));
  let counted = 0;
  while (counted < days) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    if (cursor.getUTCDay() !== 0) counted += 1;
  }
  // 09:00 UTC is 5:00 PM in Manila, so the date reads the same in the Philippines.
  return new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth(), cursor.getUTCDate(), 9));
}

/**
 * The work duration of a project: the engineer's working days on each item's latest
 * blueprint. Items are fabricated together, so the longest one sets the duration.
 */
async function latestItemQuotations(projectId: Types.ObjectId | string) {
  const blueprints = await Blueprint.find({ projectId })
    .select('projectItemId version quotation.workingDays quotation.estimatedDuration quotation.adjustedEstimatedDuration quotation.systemEstimatedDuration')
    .sort({ version: -1 })
    .lean();

  const latestByItem = new Map<string, typeof blueprints[number]['quotation']>();
  for (const blueprint of blueprints) {
    const itemKey = String(blueprint.projectItemId ?? 'project');
    if (!latestByItem.has(itemKey)) latestByItem.set(itemKey, blueprint.quotation);
  }
  return [...latestByItem.values()];
}

export async function getProjectWorkingDays(projectId: Types.ObjectId | string): Promise<number | null> {
  const days = (await latestItemQuotations(projectId)).map((quotation) => quotation?.workingDays)
    .filter((value): value is number => Number(value) > 0);
  return days.length > 0 ? Math.max(...days) : null;
}

/** Week ranges use the upper end; no guessed duration for unsupported or missing text. */
function durationWeeks(value: string): number | null {
  const match = value.trim().match(/^(\d+)(?:\s*[-–—]\s*(\d+))?\s*(?:weeks?|wks?)$/i);
  if (!match) return null;
  const low = Number(match[1]);
  const high = Number(match[2] ?? match[1]);
  return Number.isSafeInteger(high) && low > 0 && high >= low ? high : null;
}

/** Longest target across current item quotations, measured from actual fabrication start. */
export async function getProjectTargetFinishDate(projectId: Types.ObjectId | string, start: Date): Promise<Date | null> {
  const targets = (await latestItemQuotations(projectId)).flatMap((quotation): Date[] => {
    if (!quotation) return [];
    if (Number.isInteger(quotation.workingDays) && Number(quotation.workingDays) > 0 && Number(quotation.workingDays) <= 365) {
      return [addWorkingDays(start, quotation.workingDays!)];
    }
    const duration = quotation.adjustedEstimatedDuration?.trim() || quotation.estimatedDuration?.trim()
      || quotation.systemEstimatedDuration?.trim() || '';
    const working = duration.match(/^(\d+)\s+working\s+days?$/i);
    if (working && Number(working[1]) > 0 && Number(working[1]) <= 365) return [addWorkingDays(start, Number(working[1]))];
    const weeks = durationWeeks(duration);
    if (!weeks) return [];
    const [year, month, day] = MANILA_DATE.format(start).split('-').map(Number) as [number, number, number];
    const target = new Date(Date.UTC(year, month - 1, day + weeks * 7, 9));
    return Number.isFinite(target.getTime()) ? [target] : [];
  });
  return targets.length ? new Date(Math.max(...targets.map((date) => date.getTime()))) : null;
}

/**
 * Sets the target finish date when fabrication starts, from the engineer's working days or weeks.
 * Keeps a date that is already set, and never blocks fabrication if the lookup fails.
 */
export async function applyTargetFinishDate(
  project: { _id: Types.ObjectId | string; estimatedCompletionDate?: Date | null },
  now = new Date(),
) {
  if (project.estimatedCompletionDate) return;
  try {
    const target = await getProjectTargetFinishDate(project._id, now);
    if (target) project.estimatedCompletionDate = target;
  } catch (error) {
    logger.error('Could not set the project target finish date', error);
  }
}
