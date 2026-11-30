/**
 * Notification history (2026-11-30), against a REAL, throwaway MongoDB database: search and the
 * Notifications page chips run BEFORE pagination, so notices older than the newest 100 stay
 * reachable; every page is the user's own notices only; the unread count is one global number.
 *
 * Skipped unless RMV_MONGO_TEST_URI points at a local database, e.g.
 *   RMV_MONGO_TEST_URI=mongodb://127.0.0.1:27017/rmv_repro_notif_history npx vitest run notification-history
 * The database named in the URI is dropped before and after the run. Never point it at real data.
 * With other real-DB test files, run them one at a time (--no-file-parallelism): they share the database.
 */
import mongoose, { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { Notification } from '../../models/index.js';
import {
  countUnreadNotifications,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  parseNotificationListQuery,
} from './notification-list.js';

const MONGO_URI = process.env.RMV_MONGO_TEST_URI;

const cashierA = new Types.ObjectId();
const cashierB = new Types.ObjectId();
const sales = new Types.ObjectId();
const BASE = Date.UTC(2026, 9, 1); // Oct 1, 2026

type Seed = { userId: Types.ObjectId; category: string; title: string; message: string; isRead?: boolean; minutes: number; link?: string };
const seed = (rows: Seed[]) => Notification.collection.insertMany(rows.map((row) => ({
  userId: row.userId, category: row.category, title: row.title, message: row.message, link: row.link,
  isRead: row.isRead ?? false, createdAt: new Date(BASE + row.minutes * 60_000),
})));

const list = (userId: Types.ObjectId, raw: Record<string, string> = {}) => listNotifications(String(userId), parseNotificationListQuery(raw));

// The web's chips (lib/notification-filters.ts) as the generic conditions it sends.
const ASSIGNED_TITLES = 'Ocular Visit Assigned|New Appointment Assigned|Project Reassigned';

describe.runIf(Boolean(MONGO_URI))('notification history: search and chips before pagination (real database)', () => {
  beforeAll(async () => {
    await mongoose.connect(MONGO_URI!);
    if (!mongoose.connection.name.includes('repro') && !mongoose.connection.name.includes('test')) {
      throw new Error(`Refusing to use database "${mongoose.connection.name}": its name must contain "repro" or "test".`);
    }
    await mongoose.connection.dropDatabase();
    await Notification.syncIndexes();
  }, 60_000);

  afterAll(async () => {
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
    }
  });

  beforeEach(async () => {
    await Notification.deleteMany({});
    // Cashier A: 6 old design-fee notices, then 130 newer "Cash to Receive", 3 quotations, 2 project notices.
    await seed([
      ...Array.from({ length: 6 }, (_, i) => ({
        userId: cashierA, category: 'payment', title: 'Design Fee Pending', minutes: i,
        message: `Project "Old Terrace Railing ${i + 1}" has a ₱1,000.00 design fee waiting for payment.`,
        isRead: i < 2, link: '/projects/64b0000000000000000000aa/payments',
      })),
      ...Array.from({ length: 130 }, (_, i) => ({
        userId: cashierA, category: 'payment', title: 'Cash to Receive', minutes: 100 + i,
        message: `Kendl Sales collected the ₱650.00 ocular fee for APT-${1000 + i} in cash.`, link: '/cash', isRead: i % 3 === 0,
      })),
      ...Array.from({ length: 3 }, (_, i) => ({
        userId: cashierA, category: 'blueprint', title: 'Quotation Issued', minutes: 300 + i,
        message: `A customer-facing quotation for "Gate ${i}" has been issued for finance records.`,
      })),
      { userId: cashierA, category: 'project', title: 'Project Update', minutes: 400, message: 'An older project notice.' },
      { userId: cashierA, category: 'fabrication', title: 'Fabrication Update', minutes: 401, message: 'An older fabrication notice.' },
      // Cashier B mentions the same project, unread: never in A's results or counts.
      ...Array.from({ length: 5 }, (_, i) => ({
        userId: cashierB, category: 'payment', title: 'Design Fee Pending', minutes: 500 + i,
        message: `Project "Old Terrace Railing ${i + 1}" has a design fee waiting for payment.`,
      })),
      // Sales staff: assignment, reschedule and ordinary notices.
      { userId: sales, category: 'appointment', title: 'Ocular Visit Assigned', minutes: 600, message: 'You will handle APT-1.' },
      { userId: sales, category: 'project', title: 'Project Reassigned', minutes: 601, message: 'PRJ-9 is yours now.' },
      { userId: sales, category: 'appointment', title: 'Appointment Rescheduled', minutes: 602, message: 'APT-2 was rescheduled to Dec 3.' },
      { userId: sales, category: 'appointment', title: 'Schedule Changed', minutes: 603, message: 'The customer asked to Reschedule APT-3.' },
      { userId: sales, category: 'appointment', title: 'Consultation No-Show', minutes: 604, message: 'APT-4 was marked no-show.' },
      { userId: sales, category: 'project', title: 'Project Note', minutes: 605, message: 'Do not reschedule PRJ-5.' },
    ]);
  });

  it('finds a notice older than the newest 100 by searching, from the user\'s own notices only', async () => {
    const newest100 = await list(cashierA, { limit: '100' });
    expect(newest100.items.some((n) => String(n.message).includes('Old Terrace'))).toBe(false);

    const found = await list(cashierA, { q: 'old terrace' });
    expect(found.total).toBe(6);
    expect(found.items.every((n) => String(n.userId) === String(cashierA))).toBe(true);
    expect(found.items.map((n) => n.message)).toEqual(
      [6, 5, 4, 3, 2, 1].map((i) => `Project "Old Terrace Railing ${i}" has a ₱1,000.00 design fee waiting for payment.`),
    );
  });

  it('pages through every Payments notice with a search active, newest first, none twice', async () => {
    const pages = [];
    for (let page = 1; page <= 4; page += 1) pages.push(await list(cashierA, { category: 'payment', q: 'APT-1', limit: '40', page: String(page) }));
    // APT-1000 … APT-1129 all contain "APT-1".
    expect(pages[0]!.total).toBe(130);
    expect(pages.map((page) => page.items.length)).toEqual([40, 40, 40, 10]);
    expect(pages.map((page) => page.hasMore)).toEqual([true, true, true, false]);
    const ids = pages.flatMap((page) => page.items.map((n) => String(n._id)));
    expect(new Set(ids).size).toBe(130);
    const times = pages.flatMap((page) => page.items.map((n) => new Date(n.createdAt).getTime()));
    expect(times).toEqual([...times].sort((a, b) => b - a));
    expect(pages[3]!.items.at(-1)!.message).toContain('APT-1000');
  });

  it('gives the Cashier System chip every notice that is not Payments or Blueprints', async () => {
    const system = await list(cashierA, { excludeCategories: 'payment,blueprint' });
    expect(system.items.map((n) => n.title).sort()).toEqual(['Fabrication Update', 'Project Update']);
    const blueprints = await list(cashierA, { category: 'blueprint' });
    expect(blueprints.total).toBe(3);
  });

  it('keeps the Sales Staff Assigned, Appointments and Reschedule chips as the page shows them', async () => {
    const assigned = await list(sales, { titles: ASSIGNED_TITLES });
    expect(assigned.items.map((n) => n.title).sort()).toEqual(['Ocular Visit Assigned', 'Project Reassigned']);

    const appointments = await list(sales, { category: 'appointment', excludeTitles: ASSIGNED_TITLES });
    expect(appointments.items.map((n) => n.title).sort()).toEqual(['Appointment Rescheduled', 'Consultation No-Show', 'Schedule Changed']);

    // A reschedule mentioned in the title or the message, appointment notices only.
    const reschedule = await list(sales, { reschedule: 'true' });
    expect(reschedule.items.map((n) => n.title).sort()).toEqual(['Appointment Rescheduled', 'Schedule Changed']);
  });

  it('pages notices sent in the same millisecond without repeating or losing any', async () => {
    await Notification.deleteMany({});
    await seed(Array.from({ length: 30 }, (_, i) => ({ userId: cashierA, category: 'payment', title: `Same time ${i}`, message: 'x', minutes: 0 })));
    const ids: string[] = [];
    for (let page = 1; page <= 5; page += 1) ids.push(...(await list(cashierA, { limit: '7', page: String(page) })).items.map((n) => String(n._id)));
    expect(ids).toHaveLength(30);
    expect(new Set(ids).size).toBe(30);
  });

  it('uses one global unread count, whatever the page or chip, and read / read-all touch only the user\'s own', async () => {
    // A: 4 unread design-fee + 86 unread cash (i % 3 !== 0) + 3 quotations + 2 project/fabrication = 95.
    expect(await countUnreadNotifications(String(cashierA))).toBe(95);
    expect((await list(cashierA, { category: 'blueprint' })).unreadCount).toBe(95);
    expect((await list(cashierA, { q: 'nothing matches this' })).unreadCount).toBe(95);

    const oldUnread = (await list(cashierA, { q: 'Old Terrace Railing 6' })).items[0]!;
    expect(oldUnread.isRead).toBe(false);
    expect(await markNotificationRead(String(cashierA), String(oldUnread._id))).toEqual({ unreadCount: 94 });

    // Another user's id, or a malformed one, is "not found" and changes nothing.
    const bNotice = (await list(cashierB)).items[0]!;
    await expect(markNotificationRead(String(cashierA), String(bNotice._id))).rejects.toThrow('Notification not found');
    await expect(markNotificationRead(String(cashierA), 'not-an-id')).rejects.toThrow('Notification not found');
    expect(await countUnreadNotifications(String(cashierB))).toBe(5);

    expect(await markAllNotificationsRead(String(cashierA))).toEqual({ marked: 94, unreadCount: 0 });
    expect((await list(cashierA, { unreadOnly: 'true' })).total).toBe(0);
    expect(await countUnreadNotifications(String(cashierB))).toBe(5);
  });

  it('treats a search as plain text', async () => {
    await expect(list(cashierA, { q: '(1).*[' })).resolves.toMatchObject({ total: 0 });
    expect((await list(cashierA, { q: '₱1,000.00' })).total).toBe(6);
  });
});
