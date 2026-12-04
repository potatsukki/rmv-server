/** Exact Dec 7 scenario: hold the sales staff from 8:15 AM preparation until the 1 PM return. */
import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDisposableDatabase, mongooseDisposableDriver } from '../../utils/disposableTestDatabase.js';

const stubAll = vi.hoisted(() => (module: Record<string, unknown>) => Object.fromEntries(
  Object.entries(module).map(([key, value]) => [key, typeof value === 'function' ? vi.fn() : value]),
));
vi.mock('../notifications/socket.service.js', async (importOriginal) => stubAll(await importOriginal()));
vi.mock('../notifications/email.service.js', async (importOriginal) => stubAll(await importOriginal()));
vi.mock('../../services/paymongo.service.js', async (importOriginal) => stubAll(await importOriginal()));
vi.mock('../../utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
// Drives between two ocular sites (route service) are given by each test; nothing reaches the internet.
const mockComputeSiteLeg = vi.hoisted(() => vi.fn());
vi.mock('../maps/maps.service.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  computeSiteLeg: mockComputeSiteLeg,
}));

import { Appointment, BlockedSlot, SalesAvailability, SlotLock, User } from '../../models/index.js';
import { AppointmentStatus, AppointmentType, Role, ServiceType, SLOT_CODES, type SlotCode } from '../../utils/constants.js';
import { describeOcularSchedule, siteLegKey, type LatLng } from '../scheduling/travel-time.js';
import {
  agentCreateAppointment, assertOcularWindowFree, getAvailableDays, getAvailableSlots, prepareProjectOcularSchedule, reassignAppointmentSales, requestAppointment,
} from './appointments.service.js';
import { withSalesDayLocks } from './sales-day-lock.js';

// A dedicated opt-in variable keeps this fixture separate from other integration suites.
const uri = process.env.RMV_OCULAR_WINDOW_TEST_URI;
const database = createDisposableDatabase(uri, mongooseDisposableDriver(mongoose));
const DATE = '2026-12-07';

describe.runIf(Boolean(uri))('ocular round trip vs other bookings (guarded real database)', () => {
  let staff: string;
  let agent: string;
  let ocularCustomer: string;
  let otherCustomer: string;

  async function user(email: string, role: Role) {
    return String((await User.create({ email, firstName: 'Roundtrip', lastName: 'Test', roles: [role], isActive: true }))._id);
  }

  beforeAll(async () => {
    await database.setup();
    await database.whenSafe(async () => {
      for (const model of [User, Appointment, SalesAvailability, BlockedSlot, SlotLock]) await model.syncIndexes();
    });
    vi.useFakeTimers({ toFake: ['Date'] });
  }, 30_000);
  afterAll(async () => {
    vi.useRealTimers();
    await database.teardown();
  });
  beforeEach(async () => {
    vi.setSystemTime(new Date('2026-12-02T10:00:00+08:00'));
    mockComputeSiteLeg.mockReset();
    mockComputeSiteLeg.mockRejectedValue(new Error('no route in this test'));
    await database.clearCollections();
    staff = await user('staff@example.test', Role.SALES_STAFF);
    agent = await user('agent@example.test', Role.APPOINTMENT_AGENT);
    ocularCustomer = await user('ocular@example.test', Role.CUSTOMER);
    otherCustomer = await user('another@example.test', Role.CUSTOMER);
    await Appointment.create({
      customerId: ocularCustomer, bookedBy: staff, salesStaffId: staff, date: DATE,
      type: AppointmentType.OCULAR, slotCode: '10:00', status: AppointmentStatus.CONFIRMED,
      travelDurationMinutes: 30, distanceKm: 15.3,
    });
  });

  const office = (slotCode: SlotCode) => ({ date: DATE, type: AppointmentType.OFFICE, slotCode, serviceTypes: [ServiceType.RAILINGS] });

  it('blocks preparation, outbound travel, on-site time and return travel in both booking lookups', async () => {
    expect(describeOcularSchedule('10:00', { travelDurationMinutes: 30, distanceKm: 15.3 }))
      .toMatchObject({ prepFrom: '8:15 AM', onSiteStart: '10:00 AM', onSiteEnd: '11:30 AM', backAt: '1:00 PM' });
    for (const flow of [undefined, 'customer_booking'] as const) {
      const result = await getAvailableSlots({ date: DATE, type: AppointmentType.OFFICE, flow }, otherCustomer);
      expect(result.slots.filter((slot) => slot.available).map((slot) => slot.slotCode))
        .toEqual(['13:00', '14:00', '15:00', '16:00']);
    }
  });

  it.each(['09:00', '10:00', '11:00'] as SlotCode[])('rejects a customer and agent booking at %s until the staff returns', async (slotCode) => {
    await expect(requestAppointment(office(slotCode), otherCustomer, [Role.CUSTOMER])).rejects.toMatchObject({ code: 'SLOT_LOCKED' });
    await expect(agentCreateAppointment({ ...office(slotCode), customerId: otherCustomer }, agent)).rejects.toMatchObject({ code: 'SLOT_LOCKED' });
    expect(await Appointment.countDocuments()).toBe(1);
  });

  it.each(['customer', 'agent'])('allows the %s to book an office consultation exactly at the 1 PM return', async (actor) => {
    const result = actor === 'customer'
      ? await requestAppointment(office('13:00'), otherCustomer, [Role.CUSTOMER])
      : await agentCreateAppointment({ ...office('13:00'), customerId: otherCustomer }, agent);
    expect(result).toMatchObject({ date: DATE, slotCode: '13:00', status: AppointmentStatus.REQUESTED });
  });

  it('does not let an agent assign this staff while away, even if another staff keeps booking open', async () => {
    await user('free-staff@example.test', Role.SALES_STAFF);
    const result = await requestAppointment(office('11:00'), otherCustomer, [Role.CUSTOMER]);
    await expect(reassignAppointmentSales(String(result._id), { salesStaffId: staff }, agent, [Role.APPOINTMENT_AGENT]))
      .rejects.toThrow('away 8:15 AM–1:00 PM');
    expect((await Appointment.findById(result._id).lean())?.salesStaffId).toBeUndefined();
  });

  it('keeps only 4 PM for the next far-site ocular, with matching calendar capacity', async () => {
    const route = { type: AppointmentType.OCULAR, salesStaffId: staff, travelMinutes: 60, distanceKm: 24.1 };
    const slots = await getAvailableSlots({ ...route, date: DATE });
    expect(slots.slots.filter((slot) => slot.available).map((slot) => slot.slotCode)).toEqual(['16:00']);
    // 2026-12-03: each taken time says why, from the staff's own schedule (no customer details).
    const bySlot = new Map(slots.slots.map((slot) => [slot.slotCode, slot]));
    expect(bySlot.get('13:00')).toMatchObject({
      staffBusy: {
        appointmentNumber: expect.stringMatching(/^APT-20261207-/), type: 'ocular', slotCode: '10:00',
        busyFrom: '8:15 AM', busyUntil: '1:00 PM', needsFrom: '10:45 AM', needsUntil: '4:30 PM', busyFirst: true,
      },
    });
    expect(bySlot.get('09:00')).toMatchObject({ staffBusy: { needsFrom: '6:45 AM', busyFrom: '8:15 AM', busyFirst: false } });
    expect(bySlot.get('16:00')).not.toHaveProperty('staffBusy');
    expect(slots.staffSchedule).toEqual([{
      appointmentNumber: expect.stringMatching(/^APT-20261207-/), type: 'ocular', slotCode: '10:00', busyFrom: '8:15 AM', busyUntil: '1:00 PM',
    }]);
    // Without one staff member (the shared pool) there is no per-staff reason or schedule.
    const pool = await getAvailableSlots({ date: DATE, type: AppointmentType.OFFICE });
    expect(pool.slots.some((slot) => 'staffBusy' in slot)).toBe(false);
    expect(pool).not.toHaveProperty('staffSchedule');
    const month = await getAvailableDays({ ...route, month: '2026-12' }, { id: staff, roles: [Role.SALES_STAFF] });
    expect(month.days.find((day) => day.date === DATE)).toMatchObject({ status: 'partial', available: 1, total: 7 });
  });

  // 2026-12-03 user: "kahit wala namang appointment sa date na iyon ... laging 4 PM". A day with
  // nothing on it (Dec 8) offers every time, even for the far site; only Dec 7's ocular narrows it.
  it('offers every time on a day with no other appointment, even for the far site', async () => {
    const route = { type: AppointmentType.OCULAR, salesStaffId: staff, travelMinutes: 60, distanceKm: 24.1 };
    const slots = await getAvailableSlots({ ...route, date: '2026-12-08' });
    expect(slots.slots.filter((slot) => slot.available).map((slot) => slot.slotCode))
      .toEqual(['09:00', '10:00', '11:00', '13:00', '14:00', '15:00', '16:00']);
    expect(slots.staffSchedule).toEqual([]);
  });

  // 2026-12-03 QA OQ-F1: the Schedule Ocular dropdown offered times that saving then refused,
  // because a customer request without staff yet needs the only sales staff. Both now agree.
  it('offers exactly the ocular times that saving accepts when the only staff is needed by an unassigned request', async () => {
    const date = '2026-12-08';
    const route = { travelDurationMinutes: 30, distanceKm: 23.2 };
    await requestAppointment({ ...office('13:00'), date }, otherCustomer, [Role.CUSTOMER]);
    const projectCustomer = await user('project@example.test', Role.CUSTOMER);
    const lookup = () => getAvailableSlots({ date, type: AppointmentType.OCULAR, salesStaffId: staff, travelMinutes: 30, distanceKm: 23.2 });
    const saves = async () => {
      const accepted: string[] = [];
      for (const slotCode of SLOT_CODES) {
        try {
          await prepareProjectOcularSchedule({ customerId: projectCustomer, date, slotCode, salesStaffId: staff, route });
          accepted.push(slotCode);
        } catch (error) {
          expect(error).toMatchObject({ code: 'SLOT_LOCKED' });
        }
      }
      return accepted;
    };

    const alone = await lookup();
    const offered = alone.slots.filter((slot) => slot.available).map((slot) => slot.slotCode);
    expect(offered).toEqual(await saves());
    const held = alone.slots.filter((slot) => slot.heldForWaitingBooking);
    expect(held.length).toBeGreaterThan(0);
    expect(held.every((slot) => !slot.available && !('staffBusy' in slot))).toBe(true);
    const month = await getAvailableDays({ type: AppointmentType.OCULAR, salesStaffId: staff, travelMinutes: 30, distanceKm: 23.2, month: '2026-12' }, { id: staff, roles: [Role.SALES_STAFF] });
    expect(month.days.find((day) => day.date === date)?.available).toBe(offered.length);

    // A free colleague can take the request, so the staff gets those times back, and saving agrees.
    await user('colleague@example.test', Role.SALES_STAFF);
    const withColleague = await lookup();
    expect(withColleague.slots.every((slot) => slot.available && !('heldForWaitingBooking' in slot))).toBe(true);
    expect(await saves()).toEqual([...SLOT_CODES]);
  });

  it('still holds the return trip after the ocular is marked completed early', async () => {
    await Appointment.updateOne({ type: AppointmentType.OCULAR }, { status: AppointmentStatus.COMPLETED });
    const slots = await getAvailableSlots({ date: DATE, type: AppointmentType.OFFICE, salesStaffId: staff });
    expect(slots.slots.filter((slot) => slot.available).map((slot) => slot.slotCode)).toEqual(['13:00', '14:00', '15:00', '16:00']);
    await expect(requestAppointment(office('11:00'), otherCustomer, [Role.CUSTOMER])).rejects.toMatchObject({ code: 'SLOT_LOCKED' });
  });

  // QA 2026-12-04 (Bugoy Sorrento, Dec 7): a 10 AM ocular ~1 hr / 25.8 km away left only 4 PM, because the
  // staff had to return to the shop first. User decision: go straight from one site to the next.
  describe('site-to-site chaining of two oculars (QA 2026-12-04)', () => {
    const siteA: LatLng = { lat: 14.55, lng: 121.02 };
    const near: LatLng = { lat: 14.6, lng: 121.08 };
    const far: LatLng = { lat: 14.72, lng: 121.15 };
    const shopRoute = { travelDurationMinutes: 48, distanceKm: 25.8 };
    const drives = new Map([
      [siteLegKey(siteA, near), { travelMinutes: 20, distanceKm: 9 }],
      [siteLegKey(siteA, far), { travelMinutes: 45, distanceKm: 22 }],
      [siteLegKey(far, near), { travelMinutes: 45, distanceKm: 22 }],
    ]);
    let projectCustomer: string;

    beforeEach(async () => {
      await Appointment.updateOne({ type: AppointmentType.OCULAR }, { ...shopRoute, customerLocation: siteA });
      projectCustomer = await user('project@example.test', Role.CUSTOMER);
      mockComputeSiteLeg.mockImplementation(async (from: LatLng, to: LatLng) => {
        const leg = drives.get(siteLegKey(from, to));
        if (!leg) throw new Error('no route');
        return leg;
      });
    });

    const offered = async (site: LatLng) => (await getAvailableSlots({
      date: DATE, type: AppointmentType.OCULAR, salesStaffId: staff, travelMinutes: 48, distanceKm: 25.8, siteLat: site.lat, siteLng: site.lng,
    })).slots.filter((slot) => slot.available).map((slot) => slot.slotCode);
    const accepted = async (site: LatLng) => {
      const slots: string[] = [];
      for (const slotCode of SLOT_CODES) {
        try {
          await prepareProjectOcularSchedule({
            customerId: projectCustomer, date: DATE, slotCode, salesStaffId: staff, route: { ...shopRoute, customerLocation: site },
          });
          slots.push(slotCode);
        } catch (error) {
          expect(error).toMatchObject({ code: 'SLOT_LOCKED' });
        }
      }
      return slots;
    };

    it('opens 1 PM for a site 20 min from the 10 AM site, and saving accepts exactly what is offered', async () => {
      expect(await offered(near)).toEqual(['13:00', '14:00', '15:00', '16:00']);
      expect(await accepted(near)).toEqual(['13:00', '14:00', '15:00', '16:00']);
      const month = await getAvailableDays(
        { type: AppointmentType.OCULAR, salesStaffId: staff, travelMinutes: 48, distanceKm: 25.8, siteLat: near.lat, siteLng: near.lng, month: '2026-12' },
        { id: staff, roles: [Role.SALES_STAFF] },
      );
      expect(month.days.find((day) => day.date === DATE)).toMatchObject({ status: 'partial', available: 4 });
    });

    it('keeps 1 PM closed for a site 45 min away (arrives 1:30 PM) and opens 2 PM; saving agrees', async () => {
      expect(await offered(far)).toEqual(['14:00', '15:00', '16:00']);
      expect(await accepted(far)).toEqual(['14:00', '15:00', '16:00']);
    });

    it('falls back to the shop rule without a site pin or when the route lookup fails', async () => {
      const noPin = await getAvailableSlots({ date: DATE, type: AppointmentType.OCULAR, salesStaffId: staff, travelMinutes: 48, distanceKm: 25.8 });
      expect(noPin.slots.filter((slot) => slot.available).map((slot) => slot.slotCode)).toEqual(['16:00']);
      mockComputeSiteLeg.mockRejectedValue(new Error('route service down'));
      expect(await offered(near)).toEqual(['16:00']);
      expect(await accepted(near)).toEqual(['16:00']);
    });

    it('still keeps a 1 PM office consultation from this staff (back at the shop 1:30 PM)', async () => {
      const slots = await getAvailableSlots({ date: DATE, type: AppointmentType.OFFICE, salesStaffId: staff });
      expect(slots.slots.filter((slot) => slot.available).map((slot) => slot.slotCode)).toEqual(['14:00', '15:00', '16:00']);
    });

    it('two projects saving the 1 PM chain at once: only one is saved', async () => {
      const otherProjectCustomer = await user('project-2@example.test', Role.CUSTOMER);
      const save = (customerId: string) => withSalesDayLocks(async (locks) => {
        await prepareProjectOcularSchedule({
          customerId, date: DATE, slotCode: '13:00', salesStaffId: staff, locks, lockedBy: customerId, route: { ...shopRoute, customerLocation: near },
        });
        await Appointment.create({
          customerId, bookedBy: staff, salesStaffId: staff, date: DATE, type: AppointmentType.OCULAR, slotCode: '13:00',
          status: AppointmentStatus.CONFIRMED, ...shopRoute, customerLocation: near,
        });
      });
      const results = await Promise.allSettled([save(projectCustomer), save(otherProjectCustomer)]);
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(await Appointment.countDocuments({ type: AppointmentType.OCULAR, slotCode: '13:00' })).toBe(1);
    });

    it('rejects a farther pin on the 10 AM ocular that would break the 1 PM chain', async () => {
      await Appointment.create({
        customerId: projectCustomer, bookedBy: staff, salesStaffId: staff, date: DATE, type: AppointmentType.OCULAR, slotCode: '13:00',
        status: AppointmentStatus.CONFIRMED, ...shopRoute, customerLocation: near,
      });
      const tenAm = await Appointment.findOne({ type: AppointmentType.OCULAR, slotCode: '10:00' }).lean();
      // From the far pin: 11:30 + 45 min drive (1 hr) + 1 hr traffic = 1:30 PM, after the 1 PM visit.
      await expect(assertOcularWindowFree(
        { _id: tenAm!._id, type: tenAm!.type, salesStaffId: tenAm!.salesStaffId, date: DATE, slotCode: '10:00' },
        { ...shopRoute, customerLocation: far },
      )).rejects.toMatchObject({ code: 'SLOT_LOCKED' });
      // The original pin still fits.
      await expect(assertOcularWindowFree(
        { _id: tenAm!._id, type: tenAm!.type, salesStaffId: tenAm!.salesStaffId, date: DATE, slotCode: '10:00' },
        { ...shopRoute, customerLocation: siteA },
      )).resolves.toBeUndefined();
    });
  });
});
