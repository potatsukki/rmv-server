import { formatInTimeZone } from 'date-fns-tz';

const TZ = 'Asia/Manila';
type Deadline = Date | string | null | undefined;

/** Eligibility begins on the engineer's Manila target date, with no advance-day window. */
export function deadlineFreeFrom(deadline: Deadline): Date | null {
  if (!deadline) return null;
  const date = new Date(deadline);
  if (!Number.isFinite(date.getTime())) return null;
  const day = formatInTimeZone(date, TZ, 'yyyy-MM-dd');
  const freeFrom = new Date(`${day}T00:00:00+08:00`);
  return freeFrom;
}

export function deadlineReached(deadline: Deadline, now = new Date()) {
  const freeFrom = deadlineFreeFrom(deadline);
  return Boolean(freeFrom && now.getTime() >= freeFrom.getTime());
}

/** Calendar deadlines sort before missing / invalid dates; same-day ties keep name order. */
export function deadlineTime(deadline: Deadline): number {
  const date = deadlineFreeFrom(deadline);
  return date?.getTime() ?? Number.POSITIVE_INFINITY;
}
