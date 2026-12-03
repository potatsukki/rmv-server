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

import { Appointment, BlockedSlot, SalesAvailability, SlotLock, User } from '../../models/index.js';
import { AppointmentStatus, AppointmentType, Role, ServiceType, SLOT_CODES, type SlotCode } from '../../utils/constants.js';
import { describeOcularSchedule } from '../scheduling/travel-time.js';
import {
  agentCreateAppointment, getAvailableDays, getAvailableSlots, prepareProjectOcularSchedule, reassignAppointmentSales, requestAppointment,
} from './appointments.service.js';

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
});
