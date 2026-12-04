import { describe, expect, it } from 'vitest';
import { SLOT_CODES } from '../../utils/constants.js';
import { AppointmentType } from '../../utils/constants.js';
import {
  appointmentsConflict,
  byBusyStart,
  describeOcularSchedule,
  describeOcularSchedulesBySlot,
  directChainFits,
  ocularRouteFromQuery,
  siteLegKey,
  siteLegsNeeded,
  staffBusyReason,
  type LatLng,
  type ScheduledVisit,
  type SiteLeg,
  type SiteLegLookup,
} from './travel-time.js';

describe('describeOcularSchedule (the schedule every screen shows)', () => {
  it('the QA site, 48 min / 41 km at 10:00: prep 7:45, leave 8:00, measure 10:00–11:30, back 1:30 PM', () => {
    expect(describeOcularSchedule('10:00', { travelDurationMinutes: 48, distanceKm: 41 })).toEqual({
      travelMinutes: 48,
      roundedTravelMinutes: 60,
      travelLabel: '1 hr',
      distanceKm: 41,
      trafficMinutes: 60,
      nearShop: false,
      prepMinutes: 15,
      siteMinutes: 90,
      prepFrom: '7:45 AM',
      leaveAt: '8:00 AM',
      onSiteStart: '10:00 AM',
      onSiteEnd: '11:30 AM',
      backAt: '1:30 PM',
      endsAfterWorkday: false,
    });
  });

  it('a site near the shop (10 min / 3 km at 1 PM) gets no traffic allowance', () => {
    expect(describeOcularSchedule('13:00', { travelDurationMinutes: 10, distanceKm: 3 })).toMatchObject({
      travelLabel: '30 min', nearShop: true, trafficMinutes: 0, prepFrom: '12:15 PM', leaveAt: '12:30 PM', backAt: '3:00 PM',
    });
  });

  it('warns (does not block) when the staff gets back after 5:00 PM', () => {
    // 4 PM, far site: back 7:30 PM.
    expect(describeOcularSchedule('16:00', { travelDurationMinutes: 45, distanceKm: 18 }))
      .toMatchObject({ backAt: '7:30 PM', endsAfterWorkday: true });
    // 1 PM near site: back exactly 3:00 PM.
    expect(describeOcularSchedule('13:00', { travelDurationMinutes: 10, distanceKm: 3 })?.endsAfterWorkday).toBe(false);
  });

  it('is null without a route (no site pin) or without a slot', () => {
    expect(describeOcularSchedule('10:00', {})).toBeNull();
    expect(describeOcularSchedule('10:00', null)).toBeNull();
    expect(describeOcularSchedule(undefined, { travelDurationMinutes: 30, distanceKm: 10 })).toBeNull();
  });
});

describe('describeOcularSchedulesBySlot (Schedule Ocular dialog, before a time is picked)', () => {
  it('gives the schedule for every bookable slot', () => {
    const schedules = describeOcularSchedulesBySlot({ travelDurationMinutes: 48, distanceKm: 41 });

    expect(Object.keys(schedules)).toEqual([...SLOT_CODES]);
    expect(schedules['10:00']).toMatchObject({ leaveAt: '8:00 AM', backAt: '1:30 PM' });
    expect(schedules['16:00']?.endsAfterWorkday).toBe(true);
  });

  it('is empty without a route', () => {
    expect(describeOcularSchedulesBySlot(undefined)).toEqual({});
  });
});

// 2026-12-03 (Kendl, Dec 7): say why a time is taken instead of only "Staff unavailable".
describe('staffBusyReason (why one staff member cannot take a time)', () => {
  const ocularA = { type: AppointmentType.OCULAR, slotCode: '10:00', travelDurationMinutes: 30, distanceKm: 15.3 };
  const farSite = { type: AppointmentType.OCULAR, travelDurationMinutes: 60, distanceKm: 24.1 };

  it('1 PM at a 24 km site needs 10:45 AM, while the 10 AM ocular keeps the staff until 1:00 PM', () => {
    expect(staffBusyReason(ocularA, { ...farSite, slotCode: '13:00' })).toEqual({
      type: 'ocular', slotCode: '10:00', busyFrom: '8:15 AM', busyUntil: '1:00 PM',
      needsFrom: '10:45 AM', needsUntil: '4:30 PM', busyFirst: true,
    });
  });

  it('9 AM would need the staff from 6:45 AM, and the other ocular starts preparing at 8:15 AM', () => {
    expect(staffBusyReason(ocularA, { ...farSite, slotCode: '09:00' }))
      .toMatchObject({ needsFrom: '6:45 AM', needsUntil: '12:30 PM', busyFrom: '8:15 AM', busyFirst: false });
  });

  it('an ocular with no site pin takes the whole day', () => {
    expect(staffBusyReason({ type: AppointmentType.OCULAR, slotCode: '10:00' }, { ...farSite, slotCode: '16:00' }))
      .toMatchObject({ busyFrom: null, busyUntil: null, busyFirst: true });
  });

  it('a consultation is busy for its one-hour slot', () => {
    expect(staffBusyReason({ type: AppointmentType.OFFICE, slotCode: '14:00' }, { ...farSite, slotCode: '13:00' }))
      .toMatchObject({ type: 'office', busyFrom: '2:00 PM', busyUntil: '3:00 PM', busyFirst: false });
  });

  it('orders busy times earliest first, a whole-day ocular first', () => {
    const office = { type: AppointmentType.OFFICE, slotCode: '09:00' };
    const noPin = { type: AppointmentType.OCULAR, slotCode: '15:00' };
    expect(byBusyStart([office, ocularA, noPin])).toEqual([noPin, ocularA, office]);
  });
});

describe('site-to-site chaining (QA Dec 7: 1 PM closed after a 10 AM ocular, user decision 2026-12-04)', () => {
  const siteA: LatLng = { lat: 14.55, lng: 121.02 };
  const siteB: LatLng = { lat: 14.6, lng: 121.08 };
  const siteC: LatLng = { lat: 14.7, lng: 121.1 };
  // The QA route: ~1 hr drive / 25.8 km from the shop, so 7:45 AM–1:30 PM at 10:00.
  const ocular = (slotCode: string, customerLocation?: LatLng): ScheduledVisit => ({
    type: AppointmentType.OCULAR, slotCode, travelDurationMinutes: 48, distanceKm: 25.8, customerLocation,
  });
  const office = (slotCode: string): ScheduledVisit => ({ type: AppointmentType.OFFICE, slotCode });
  const legs = (entries: Array<[LatLng, LatLng, SiteLeg]>): SiteLegLookup => {
    const map = new Map(entries.map(([from, to, leg]) => [siteLegKey(from, to), leg]));
    return (from, to) => map.get(siteLegKey(from, to));
  };
  const bugoy10 = ocular('10:00', siteA);
  const slotsFree = (siteLegs: SiteLegLookup | undefined, site = siteB) => SLOT_CODES
    .filter((slotCode) => !appointmentsConflict(ocular(slotCode, site), bugoy10, siteLegs));

  it('without the drive between the sites it stays "back to the shop": only 4 PM, as in the QA screenshot', () => {
    expect(slotsFree(undefined)).toEqual(['16:00']);
    expect(slotsFree(legs([]))).toEqual(['16:00']);
  });

  it('site B 20 min from site A: done 11:30 + 30 min drive + 1 hr traffic = 1:00 PM, so 1 PM opens', () => {
    const siteLegs = legs([[siteA, siteB, { travelMinutes: 20, distanceKm: 9 }]]);
    expect(directChainFits(bugoy10, ocular('13:00', siteB), siteLegs)).toBe(true);
    expect(slotsFree(siteLegs)).toEqual(['13:00', '14:00', '15:00', '16:00']);
  });

  it('site B 45 min from site A: arrives 1:30 PM, so 1 PM stays closed and 2 PM opens', () => {
    const siteLegs = legs([[siteA, siteB, { travelMinutes: 45, distanceKm: 22 }]]);
    expect(slotsFree(siteLegs)).toEqual(['14:00', '15:00', '16:00']);
  });

  it('sites 4 km or less apart get no traffic allowance: 11:30 + 30 min = 12:00, 1 PM opens', () => {
    const siteLegs = legs([[siteA, siteB, { travelMinutes: 10, distanceKm: 3 }]]);
    expect(directChainFits(bugoy10, ocular('13:00', siteB), siteLegs)).toBe(true);
    // 11 AM is still taken: the staff is on site A until 11:30.
    expect(slotsFree(siteLegs)).toEqual(['13:00', '14:00', '15:00', '16:00']);
  });

  it('works when the new ocular is the earlier one (new 9 AM site B, then the 1 PM site A)', () => {
    const existing1pm = ocular('13:00', siteA);
    const siteLegs = legs([[siteB, siteA, { travelMinutes: 20, distanceKm: 9 }]]);
    // 9:00 + 1.5 hr = 10:30 + 1.5 hr drive = 12:00 ≤ 1 PM.
    expect(appointmentsConflict(ocular('09:00', siteB), existing1pm, siteLegs)).toBe(false);
    expect(appointmentsConflict(existing1pm, ocular('09:00', siteB), siteLegs)).toBe(false);
    // Only the drive from the earlier site to the later one counts.
    expect(appointmentsConflict(ocular('09:00', siteB), existing1pm, legs([[siteA, siteB, { travelMinutes: 20, distanceKm: 9 }]]))).toBe(true);
  });

  it('three oculars in a day chain one after another (10 AM A → 1 PM B → 4 PM C)', () => {
    const siteLegs = legs([
      [siteA, siteB, { travelMinutes: 20, distanceKm: 9 }],
      [siteB, siteC, { travelMinutes: 20, distanceKm: 9 }],
      [siteA, siteC, { travelMinutes: 40, distanceKm: 20 }],
    ]);
    const visitB = ocular('13:00', siteB);
    const visitC = ocular('16:00', siteC);
    expect(appointmentsConflict(visitB, bugoy10, siteLegs)).toBe(false);
    expect(appointmentsConflict(visitC, visitB, siteLegs)).toBe(false);
    expect(appointmentsConflict(visitC, bugoy10, siteLegs)).toBe(false);
  });

  it('needs both site pins and both routes; otherwise the shop rule stays', () => {
    const siteLegs = legs([[siteA, siteB, { travelMinutes: 20, distanceKm: 9 }]]);
    expect(appointmentsConflict(ocular('13:00'), bugoy10, siteLegs)).toBe(true);
    expect(appointmentsConflict(ocular('13:00', siteB), ocular('10:00'), siteLegs)).toBe(true);
    const noRoute: ScheduledVisit = { type: AppointmentType.OCULAR, slotCode: '13:00', customerLocation: siteB };
    expect(appointmentsConflict(noRoute, bugoy10, siteLegs)).toBe(true);
  });

  it('office consultations are unchanged: 1 PM office is still taken (back at the shop 1:30 PM), 2 PM is free', () => {
    const siteLegs = legs([[siteA, siteB, { travelMinutes: 20, distanceKm: 9 }]]);
    expect(appointmentsConflict(office('13:00'), bugoy10, siteLegs)).toBe(true);
    expect(appointmentsConflict(office('14:00'), bugoy10, siteLegs)).toBe(false);
  });

  it('siteLegsNeeded asks only for drives that could open a time (earlier site → later site, gap ≥ 1.5 hr)', () => {
    const pairs = siteLegsNeeded(SLOT_CODES.map((slotCode) => ocular(slotCode, siteB)), [bugoy10, office('15:00')]);
    // 9 AM/11 AM are too close to 10 AM (on site until 11:30); 4 PM does not clash at all.
    expect(pairs).toEqual([{ from: siteA, to: siteB }]);
    expect(siteLegsNeeded([ocular('13:00')], [bugoy10])).toEqual([]);
  });

  it('ocularRouteFromQuery reads the site pin (siteLat/siteLng) as raw query strings', () => {
    expect(ocularRouteFromQuery('48', '25.8', '14.55', '121.02')).toEqual({
      travelDurationMinutes: 48, distanceKm: 25.8, customerLocation: { lat: 14.55, lng: 121.02 },
    });
    expect(ocularRouteFromQuery('48', '25.8')).toEqual({ travelDurationMinutes: 48, distanceKm: 25.8 });
    expect(ocularRouteFromQuery('48', '25.8', '', '121.02')).toEqual({ travelDurationMinutes: 48, distanceKm: 25.8 });
  });
});
