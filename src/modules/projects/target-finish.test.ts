import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ blueprintFind: vi.fn(), loggerError: vi.fn() }));

vi.mock('../../models/Blueprint.js', () => ({ Blueprint: { find: mocks.blueprintFind } }));
vi.mock('../../utils/logger.js', () => ({ logger: { info: vi.fn(), error: mocks.loggerError } }));

import { addWorkingDays, applyTargetFinishDate, getProjectWorkingDays, getProjectTargetFinishDate } from './target-finish.js';
import { deadlineReached } from './fabrication-deadline.js';

function blueprints(value: object[]) {
  mocks.blueprintFind.mockReturnValue({
    select: () => ({ sort: () => ({ lean: vi.fn().mockResolvedValue(value) }) }),
  });
}

// Manila date (YYYY-MM-DD) of a stored target date.
const manilaDate = (date: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(date);

describe('addWorkingDays', () => {
  it('counts Monday to Saturday and skips Sundays', () => {
    // Thursday, Nov 12, 2026 (Manila) + 3 working days → Fri 13, Sat 14, (Sun skipped) Mon 16
    expect(manilaDate(addWorkingDays(new Date('2026-11-12T02:00:00Z'), 3))).toBe('2026-11-16');
    // Saturday + 1 → Monday
    expect(manilaDate(addWorkingDays(new Date('2026-11-14T02:00:00Z'), 1))).toBe('2026-11-16');
    // 10 working days from Monday Nov 9 → Friday Nov 20
    expect(manilaDate(addWorkingDays(new Date('2026-11-09T01:00:00Z'), 10))).toBe('2026-11-20');
  });

  it('uses the Manila calendar day, not UTC', () => {
    // 11:30 PM UTC on Nov 11 is already Thursday Nov 12 in Manila.
    expect(manilaDate(addWorkingDays(new Date('2026-11-11T23:30:00Z'), 1))).toBe('2026-11-13');
  });
});

describe('getProjectWorkingDays', () => {
  beforeEach(() => vi.clearAllMocks());

  it('takes the latest blueprint of each item and the longest item', async () => {
    blueprints([
      { projectItemId: 'item-1', version: 3, quotation: { workingDays: 8 } },
      { projectItemId: 'item-2', version: 2, quotation: { workingDays: 12 } },
      { projectItemId: 'item-1', version: 2, quotation: { workingDays: 20 } },
    ]);

    expect(await getProjectWorkingDays('project-1')).toBe(12);
  });

  it('returns null when no blueprint has working days', async () => {
    blueprints([{ projectItemId: 'item-1', version: 1, quotation: { estimatedDuration: '2-3 Weeks' } }]);
    expect(await getProjectWorkingDays('project-1')).toBeNull();
  });
});

describe('applyTargetFinishDate', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ['2 Weeks', '2026-12-14'],
    ['2-3 Weeks', '2026-12-21'],
    ['2–3 weeks', '2026-12-21'],
    ['1 Week', '2026-12-07'],
  ])('uses the engineer estimate %s through its target date %s', async (estimatedDuration, expected) => {
    blueprints([{ version: 1, quotation: { estimatedDuration } }]);
    const project: { _id: string; estimatedCompletionDate?: Date } = { _id: 'project-1' };
    await applyTargetFinishDate(project, new Date('2026-11-30T02:00:00Z'));
    expect(manilaDate(project.estimatedCompletionDate!)).toBe(expected);
    expect(project.estimatedCompletionDate!.toISOString()).toContain('T09:00:00.000Z');
    if (estimatedDuration === '2 Weeks') {
      expect(deadlineReached(project.estimatedCompletionDate, new Date('2026-12-11T02:00:00Z'))).toBe(false);
      expect(deadlineReached(project.estimatedCompletionDate, new Date('2026-12-13T16:00:00Z'))).toBe(true);
    }
  });

  it('counts weeks as calendar weeks, including a Sunday fabrication start', async () => {
    blueprints([{ version: 1, quotation: { estimatedDuration: '2 weeks' } }]);
    const target = await getProjectTargetFinishDate('project-1', new Date('2026-11-29T02:00:00Z'));
    expect(manilaDate(target!)).toBe('2026-12-13');
  });

  it('prefers explicit working days over a generic weeks suggestion', async () => {
    blueprints([{ version: 1, quotation: { workingDays: 2, estimatedDuration: '2-3 Weeks' } }]);
    const target = await getProjectTargetFinishDate('project-1', new Date('2026-11-30T02:00:00Z'));
    expect(manilaDate(target!)).toBe('2026-12-02');
  });

  it('uses the longest latest item estimate and an engineer-adjusted duration', async () => {
    blueprints([
      { projectItemId: 'a', version: 3, quotation: { estimatedDuration: '2 Weeks' } },
      { projectItemId: 'b', version: 2, quotation: { adjustedEstimatedDuration: '4 Weeks', estimatedDuration: '2-3 Weeks' } },
      { projectItemId: 'a', version: 1, quotation: { estimatedDuration: '10 Weeks' } },
    ]);
    const target = await getProjectTargetFinishDate('project-1', new Date('2026-11-30T02:00:00Z'));
    expect(manilaDate(target!)).toBe('2026-12-28');
  });

  it('leaves missing or unsupported estimates unknown instead of guessing a duration', async () => {
    blueprints([{ version: 1, quotation: { estimatedDuration: 'To be confirmed' } }]);
    expect(await getProjectTargetFinishDate('project-1', new Date())).toBeNull();
  });

  it('sets the target finish date from the quoted working days', async () => {
    blueprints([{ projectItemId: 'item-1', version: 1, quotation: { workingDays: 3 } }]);
    const project: { _id: string; estimatedCompletionDate?: Date } = { _id: 'project-1' };

    await applyTargetFinishDate(project, new Date('2026-11-12T02:00:00Z'));

    expect(manilaDate(project.estimatedCompletionDate!)).toBe('2026-11-16');
  });

  it('keeps a date that is already set', async () => {
    const existing = new Date('2026-12-01T09:00:00Z');
    const project = { _id: 'project-1', estimatedCompletionDate: existing };

    await applyTargetFinishDate(project);

    expect(project.estimatedCompletionDate).toBe(existing);
    expect(mocks.blueprintFind).not.toHaveBeenCalled();
  });

  it('leaves the date empty without working days and never throws', async () => {
    blueprints([]);
    const project: { _id: string; estimatedCompletionDate?: Date } = { _id: 'project-1' };
    await applyTargetFinishDate(project);
    expect(project.estimatedCompletionDate).toBeUndefined();

    mocks.blueprintFind.mockImplementation(() => { throw new Error('db down'); });
    await expect(applyTargetFinishDate(project)).resolves.toBeUndefined();
    expect(mocks.loggerError).toHaveBeenCalled();
  });
});
