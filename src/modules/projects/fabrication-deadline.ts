import { formatInTimeZone } from 'date-fns-tz';

const TZ = 'Asia/Manila';
type Deadline = Date | string | null | undefined;

/** Manila calendar midnight at the start of the eligibility window, not N x 24h from now. */
export function deadlineFreeFrom(deadline: Deadline, days: number): Date | null {
  if (!deadline) return null;
  const date = new Date(deadline);
  if (!Number.isFinite(date.getTime())) return null;
  const day = formatInTimeZone(date, TZ, 'yyyy-MM-dd');
  const freeFrom = new Date(`${day}T00:00:00+08:00`);
  freeFrom.setUTCDate(freeFrom.getUTCDate() - days);
  return freeFrom;
}

export function deadlineWithinWindow(deadline: Deadline, days: number, now = new Date()) {
  const freeFrom = deadlineFreeFrom(deadline, days);
  return Boolean(freeFrom && now.getTime() >= freeFrom.getTime());
}

/** Calendar deadlines sort before missing / invalid dates; same-day ties keep name order. */
export function deadlineTime(deadline: Deadline): number {
  const date = deadlineFreeFrom(deadline, 0);
  return date?.getTime() ?? Number.POSITIVE_INFINITY;
}
