import { AppointmentStatus, AppointmentType, SLOT_CODES } from '../../utils/constants.js';

/**
 * Travel time and staff busy time — the single source of truth for RMV scheduling.
 *
 * Every capacity check (customer booking, agent booking, staff assignment, reschedule, ocular
 * scheduling, the staff picker) and every schedule shown on screen comes from these functions.
 * The web does not compute travel time: the API sends `ocularSchedule` / `travelLabel` from here.
 *
 * Model (user decisions 2026-11-26, chaining 2026-12-04):
 * - A consultation keeps its sales staff busy for its one-hour slot at the office.
 * - An ocular visit is a round trip shop → site → shop: preparation (15 min) + the rounded drive
 *   + a traffic allowance each way + 1.5 hr on site.
 * - Two oculars of one staff member on one day may be chained: after 1.5 hr at the earlier site
 *   the staff drives straight to the later one (directChainFits). The drive between the sites is
 *   rounded and gets the same traffic allowance. Without both site pins, or without that drive
 *   (route lookup failed), the staff goes back to the shop between them, as before.
 * - The route (OpenRouteService, shop → site) has no live traffic, so the allowance stands in for it.
 * - An ocular visit with no route yet (no site pin) keeps its staff busy the whole day.
 * - Getting back after 5:00 PM is a warning, not a block.
 */

/** Every appointment slot (SLOT_CODES) is one hour long. */
export const APPOINTMENT_SLOT_MINUTES = 60;
/** Time on site for an ocular visit (measuring). */
export const OCULAR_SITE_MINUTES = 90;
/** Preparing and loading before leaving the shop for an ocular visit. */
export const OCULAR_PREP_MINUTES = 15;
/** Traffic allowance added to each one-way trip of an ocular visit (the route has no live traffic). */
export const OCULAR_TRAFFIC_BUFFER_MINUTES = 60;
/** A site this close to the shop (route km) gets no traffic allowance. */
export const OCULAR_NEAR_SHOP_KM = 4;
/** The route's drive time is rounded up to this step, so the schedule has no odd minutes. */
export const OCULAR_TRAVEL_STEP_MINUTES = 30;
/** End of the last slot (5:00 PM): getting back later is shown as a warning. */
export const WORKDAY_END_MINUTES = 17 * 60;
/** Asia/Manila is UTC+8 all year (no daylight saving). */
const MANILA_OFFSET_MINUTES = 8 * 60;

/**
 * Statuses that give the staff's time back at once in the database queries. A finished appointment
 * is decided by holdsStaffTime: a consultation frees it at once, an ocular visit once the trip back ends.
 */
export const SALES_SLOT_FREEING_STATUSES: AppointmentStatus[] = [
  AppointmentStatus.CANCELLED,
  AppointmentStatus.NO_SHOW,
];

export function slotStartMinutes(slotCode: string | undefined | null): number | undefined {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(slotCode ?? '').trim());
  if (!match) return undefined;
  return Number(match[1]) * 60 + Number(match[2]);
}

/** True when two slots on the same date overlap in time ([start, start + 60 min)). */
export function slotsOverlap(a: string | undefined | null, b: string | undefined | null): boolean {
  const startA = slotStartMinutes(a);
  const startB = slotStartMinutes(b);
  if (startA === undefined || startB === undefined) return Boolean(a) && a === b;
  return startA < startB + APPOINTMENT_SLOT_MINUTES && startB < startA + APPOINTMENT_SLOT_MINUTES;
}

/** Drive time rounded up to the next 30 min (48 → 60, 70 → 90); 0 stays 0. */
export function roundTravelMinutes(travelMinutes: number): number {
  return Math.ceil(Math.max(0, travelMinutes) / OCULAR_TRAVEL_STEP_MINUTES) * OCULAR_TRAVEL_STEP_MINUTES;
}

export function isNearShop(distanceKm?: number | null): boolean {
  return typeof distanceKm === 'number' && Number.isFinite(distanceKm) && distanceKm <= OCULAR_NEAR_SHOP_KM;
}

/** One-way trip to an ocular site: rounded drive + the traffic allowance (none for a site near the shop). */
export function legMinutes(travelMinutes: number, distanceKm?: number | null): number {
  return roundTravelMinutes(travelMinutes) + (isNearShop(distanceKm) ? 0 : OCULAR_TRAFFIC_BUFFER_MINUTES);
}

/** A map point (WGS84). */
export type LatLng = { lat: number; lng: number };

/** An ocular site's route from the shop, as saved on the appointment. */
export type OcularRoute = {
  /** One-way drive from the shop (route estimate, no traffic). */
  travelDurationMinutes?: number | null;
  /** Route distance from the shop. */
  distanceKm?: number | null;
  /** The site pin (same field as the appointment), so two oculars on one day can be chained. */
  customerLocation?: { lat?: number | null; lng?: number | null } | null;
};

/**
 * The route a lookup passed as query strings (`travelMinutes`, `distanceKm`, and the site pin
 * `siteLat`/`siteLng`), or undefined when there is none. Express 5 keeps req.query as raw strings
 * even after validation.
 */
export function ocularRouteFromQuery(
  travelMinutes?: unknown,
  distanceKm?: unknown,
  siteLat?: unknown,
  siteLng?: unknown,
): OcularRoute | undefined {
  const toNumber = (value: unknown, min = 0) => {
    if (value === undefined || value === null || value === '') return undefined;
    const number = Number(value);
    return Number.isFinite(number) && number >= min ? number : undefined;
  };
  const travel = toNumber(travelMinutes);
  if (travel === undefined) return undefined;
  const lat = toNumber(siteLat, -90);
  const lng = toNumber(siteLng, -180);
  return {
    travelDurationMinutes: travel,
    distanceKm: toNumber(distanceKm),
    ...(lat !== undefined && lng !== undefined ? { customerLocation: { lat, lng } } : {}),
  };
}

export type ScheduledVisit = OcularRoute & {
  type?: AppointmentType | string | null;
  slotCode?: string | null;
};

function routeMinutes(visit: OcularRoute): number | undefined {
  const travel = visit.travelDurationMinutes;
  return typeof travel === 'number' && Number.isFinite(travel) && travel >= 0 ? travel : undefined;
}

/**
 * Minutes of the day [start, end) the visit keeps its sales staff busy: a consultation is its
 * slot; an ocular visit runs from preparing at the shop until getting back. Null when that is
 * unknown (an ocular visit with no route): it then takes the whole day.
 */
export function staffBusyWindow(visit: ScheduledVisit): { start: number; end: number } | null {
  const start = slotStartMinutes(visit.slotCode);
  if (start === undefined) return null;
  if (visit.type !== AppointmentType.OCULAR) return { start, end: start + APPOINTMENT_SLOT_MINUTES };
  const travel = routeMinutes(visit);
  if (travel === undefined) return null;
  const leg = legMinutes(travel, visit.distanceKm);
  return { start: start - leg - OCULAR_PREP_MINUTES, end: start + OCULAR_SITE_MINUTES + leg };
}

/** The site pin of a visit, or undefined when it has none. */
export function siteLocation(visit: OcularRoute): LatLng | undefined {
  const lat = visit.customerLocation?.lat;
  const lng = visit.customerLocation?.lng;
  return typeof lat === 'number' && Number.isFinite(lat) && typeof lng === 'number' && Number.isFinite(lng)
    ? { lat, lng }
    : undefined;
}

/** The drive between two ocular sites, as the route service gave it (no traffic). */
export type SiteLeg = { travelMinutes: number; distanceKm: number };
/** The drive from one site to another, or undefined when it is not known (no chaining then). */
export type SiteLegLookup = (from: LatLng, to: LatLng) => SiteLeg | undefined;

/** One drive between two sites ("from>to"), keyed like the route cache (5 decimals). */
export function siteLegKey(from: LatLng, to: LatLng): string {
  return `${from.lat.toFixed(5)},${from.lng.toFixed(5)}>${to.lat.toFixed(5)},${to.lng.toFixed(5)}`;
}

/** Both oculars have a route and a pin, and the earlier one ends early enough that a chain could fit. */
function chainCandidate(earlier: ScheduledVisit, later: ScheduledVisit) {
  if (earlier.type !== AppointmentType.OCULAR || later.type !== AppointmentType.OCULAR) return undefined;
  if (!staffBusyWindow(earlier) || !staffBusyWindow(later)) return undefined;
  const start = slotStartMinutes(earlier.slotCode);
  const laterStart = slotStartMinutes(later.slotCode);
  if (start === undefined || laterStart === undefined || start + OCULAR_SITE_MINUTES > laterStart) return undefined;
  const from = siteLocation(earlier);
  const to = siteLocation(later);
  return from && to ? { start, laterStart, from, to } : undefined;
}

/**
 * True when the staff can go straight from the earlier ocular's site to the later one's (user
 * decision 2026-12-04): 1.5 hr on site, then the drive between the sites (rounded up to 30 min, plus
 * the traffic allowance unless they are 4 km or less apart) ends by the later visit's time. No prep
 * at the shop and no trip back in between. False without both pins or without the drive.
 */
export function directChainFits(earlier: ScheduledVisit, later: ScheduledVisit, siteLegs?: SiteLegLookup): boolean {
  if (!siteLegs) return false;
  const candidate = chainCandidate(earlier, later);
  if (!candidate) return false;
  const leg = siteLegs(candidate.from, candidate.to);
  if (!leg) return false;
  return candidate.start + OCULAR_SITE_MINUTES + legMinutes(leg.travelMinutes, leg.distanceKm) <= candidate.laterStart;
}

/**
 * True when one sales staff member can't hold both appointments on the same date: their busy
 * times overlap (staffBusyWindow) and, for two oculars, the staff can't go straight from the
 * earlier site to the later one (directChainFits, only with `siteLegs`). An ocular visit with no
 * route still takes the whole day.
 */
export function appointmentsConflict(a: ScheduledVisit, b: ScheduledVisit, siteLegs?: SiteLegLookup): boolean {
  const windowA = staffBusyWindow(a);
  const windowB = staffBusyWindow(b);
  if (windowA && windowB) {
    if (!(windowA.start < windowB.end && windowB.start < windowA.end)) return false;
    return !directChainFits(a, b, siteLegs) && !directChainFits(b, a, siteLegs);
  }
  return a.type === AppointmentType.OCULAR
    || b.type === AppointmentType.OCULAR
    || slotsOverlap(a.slotCode, b.slotCode);
}

/**
 * The drives between sites a chain check needs: for each incoming visit and each other ocular it
 * clashes with via the shop, the drive from the earlier site to the later one, when the gap leaves
 * room for 1.5 hr on site. Deduplicated, so each drive is looked up once.
 */
export function siteLegsNeeded(incoming: ScheduledVisit[], others: ScheduledVisit[]): Array<{ from: LatLng; to: LatLng }> {
  const pairs = new Map<string, { from: LatLng; to: LatLng }>();
  for (const visit of incoming) {
    for (const other of others) {
      if (!appointmentsConflict(visit, other)) continue;
      const startVisit = slotStartMinutes(visit.slotCode) ?? 0;
      const startOther = slotStartMinutes(other.slotCode) ?? 0;
      const candidate = startVisit <= startOther ? chainCandidate(visit, other) : chainCandidate(other, visit);
      if (candidate) pairs.set(siteLegKey(candidate.from, candidate.to), { from: candidate.from, to: candidate.to });
    }
  }
  return [...pairs.values()];
}

/** "8:05 AM" for minutes of the day. */
export function formatMinutesLabel(totalMinutes: number) {
  const minutes = ((Math.round(totalMinutes) % 1440) + 1440) % 1440;
  const hour = Math.floor(minutes / 60);
  const minute = minutes % 60;
  return `${hour % 12 || 12}:${String(minute).padStart(2, '0')} ${hour >= 12 ? 'PM' : 'AM'}`;
}

/** "45 min", "1 hr 30 min", "2 hr". */
export function formatTravelDuration(minutes: number) {
  const total = Math.max(0, Math.round(minutes));
  const hours = Math.floor(total / 60);
  const rest = total % 60;
  if (!hours) return `${rest} min`;
  return rest ? `${hours} hr ${rest} min` : `${hours} hr`;
}

/** The drive time as shown everywhere (rounded): "30 min", "1 hr", "1 hr 30 min". */
export function travelLabel(travelMinutes: number) {
  return formatTravelDuration(roundTravelMinutes(travelMinutes));
}

/** "7:45 AM–1:30 PM": the time an ocular visit keeps its staff busy, or null when unknown. */
export function formatOcularBusyWindow(visit: ScheduledVisit): string | null {
  if (visit.type !== AppointmentType.OCULAR) return null;
  const window = staffBusyWindow(visit);
  return window ? `${formatMinutesLabel(window.start)}–${formatMinutesLabel(window.end)}` : null;
}

/** A visit's busy time as labels ("8:15 AM" to "1:00 PM"), or nulls when it takes the whole day. */
export function staffBusyLabels(visit: ScheduledVisit): { busyFrom: string | null; busyUntil: string | null } {
  const window = staffBusyWindow(visit);
  return window
    ? { busyFrom: formatMinutesLabel(window.start), busyUntil: formatMinutesLabel(window.end) }
    : { busyFrom: null, busyUntil: null };
}

/**
 * Why one sales staff member can't take a new visit at a time (Schedule Ocular dialog): the
 * clashing appointment's busy time and the new visit's own, both from staffBusyWindow.
 */
export interface StaffBusyReason {
  type: string;
  slotCode: string;
  /** The clashing appointment's busy time; null when it takes the whole day (ocular with no site pin). */
  busyFrom: string | null;
  busyUntil: string | null;
  /** The new visit's own busy time at this slot (prep at the shop until back); null when unknown. */
  needsFrom: string | null;
  needsUntil: string | null;
  /** The other appointment starts first, so the staff is not back yet when the new visit needs them. */
  busyFirst: boolean;
}

export function staffBusyReason(existing: ScheduledVisit, incoming: ScheduledVisit): StaffBusyReason {
  const busy = staffBusyWindow(existing);
  const needs = staffBusyLabels(incoming);
  const needsWindow = staffBusyWindow(incoming);
  return {
    type: String(existing.type ?? AppointmentType.OFFICE),
    slotCode: String(existing.slotCode ?? ''),
    ...staffBusyLabels(existing),
    needsFrom: needs.busyFrom,
    needsUntil: needs.busyUntil,
    busyFirst: !busy || !needsWindow || busy.start <= needsWindow.start,
  };
}

/** Earliest busy time first; a visit that takes the whole day comes first. */
export function byBusyStart<T extends ScheduledVisit>(visits: T[]): T[] {
  const start = (visit: T) => staffBusyWindow(visit)?.start ?? Number.NEGATIVE_INFINITY;
  return [...visits].sort((a, b) => {
    const startA = start(a);
    const startB = start(b);
    return startA === startB ? 0 : startA < startB ? -1 : 1;
  });
}

export interface OcularSchedule {
  /** Raw route estimate (no traffic), as saved. */
  travelMinutes: number;
  /** Drive rounded up to 30 min. */
  roundedTravelMinutes: number;
  /** "1 hr" */
  travelLabel: string;
  distanceKm: number | null;
  /** Traffic allowance per way (0 near the shop). */
  trafficMinutes: number;
  nearShop: boolean;
  prepMinutes: number;
  siteMinutes: number;
  /** "7:45 AM" — start preparing at the shop (the staff's busy time starts here). */
  prepFrom: string;
  /** "8:00 AM" — leave the shop. */
  leaveAt: string;
  /** "10:00 AM" */
  onSiteStart: string;
  /** "11:30 AM" */
  onSiteEnd: string;
  /** "1:30 PM" — back at the shop (the staff's busy time ends here). */
  backAt: string;
  /** Getting back after 5:00 PM (a warning, not a block). */
  endsAfterWorkday: boolean;
}

/** The ocular schedule every screen shows, or null when the slot or the route is unknown. */
export function describeOcularSchedule(slotCode: string | null | undefined, route: OcularRoute | null | undefined): OcularSchedule | null {
  const start = slotStartMinutes(slotCode);
  const travel = route ? routeMinutes(route) : undefined;
  if (start === undefined || travel === undefined) return null;
  const distanceKm = typeof route?.distanceKm === 'number' && Number.isFinite(route.distanceKm) ? route.distanceKm : null;
  const nearShop = isNearShop(distanceKm);
  const leg = legMinutes(travel, distanceKm);
  const back = start + OCULAR_SITE_MINUTES + leg;
  return {
    travelMinutes: travel,
    roundedTravelMinutes: roundTravelMinutes(travel),
    travelLabel: travelLabel(travel),
    distanceKm,
    trafficMinutes: nearShop ? 0 : OCULAR_TRAFFIC_BUFFER_MINUTES,
    nearShop,
    prepMinutes: OCULAR_PREP_MINUTES,
    siteMinutes: OCULAR_SITE_MINUTES,
    prepFrom: formatMinutesLabel(start - leg - OCULAR_PREP_MINUTES),
    leaveAt: formatMinutesLabel(start - leg),
    onSiteStart: formatMinutesLabel(start),
    onSiteEnd: formatMinutesLabel(start + OCULAR_SITE_MINUTES),
    backAt: formatMinutesLabel(back),
    endsAfterWorkday: back > WORKDAY_END_MINUTES,
  };
}

/**
 * The schedule for every bookable slot (SLOT_CODES), for a route that has no slot yet: the
 * Schedule Ocular dialog shows the one for the picked time instead of computing it on the web.
 */
export function describeOcularSchedulesBySlot(route: OcularRoute | null | undefined): Record<string, OcularSchedule> {
  const schedules: Record<string, OcularSchedule> = {};
  for (const slotCode of SLOT_CODES) {
    const schedule = describeOcularSchedule(slotCode, route);
    if (schedule) schedules[slotCode] = schedule;
  }
  return schedules;
}

/** Epoch ms of a Manila date (yyyy-MM-dd) + minutes of that day. */
function manilaTimestamp(date: string, minutesOfDay: number): number | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) return undefined;
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) + (minutesOfDay - MANILA_OFFSET_MINUTES) * 60_000;
}

/** A visit that has happened: completed (incl. Customer Declined / office No Show) or a consultation finished as Ready for Ocular. */
const FINISHED_STATUSES: AppointmentStatus[] = [AppointmentStatus.COMPLETED, AppointmentStatus.READY_FOR_OCULAR];

/**
 * True when the appointment still takes its sales staff's time. Cancelled and no-show give it back
 * at once. A finished consultation does too, so a consultation closed early (e.g. Customer
 * Declined) makes its hour vacant again (user decision 2026-11-27). A finished ocular visit keeps
 * the staff busy until the trip back ends, because they are still on the road.
 */
export function holdsStaffTime(
  appointment: ScheduledVisit & { status?: AppointmentStatus | string | null; date?: string | null },
  now: Date = new Date(),
): boolean {
  if (SALES_SLOT_FREEING_STATUSES.includes(appointment.status as AppointmentStatus)) return false;
  if (!FINISHED_STATUSES.includes(appointment.status as AppointmentStatus)) return true;
  if (appointment.type !== AppointmentType.OCULAR) return false;
  const end = staffBusyWindow(appointment)?.end ?? 24 * 60;
  const endsAt = appointment.date ? manilaTimestamp(appointment.date, end) : undefined;
  return endsAt !== undefined && endsAt > now.getTime();
}
