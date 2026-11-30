import { describe, expect, it, vi } from 'vitest';

vi.mock('../../models/index.js', () => ({ Notification: {} }));

import { buildNotificationListFilter, parseNotificationListQuery } from './notification-list.js';
import router from './notification.routes.js';

const USER = '64b000000000000000000001';

describe('parseNotificationListQuery', () => {
  it('defaults to page 1, 20 per page, no conditions', () => {
    expect(parseNotificationListQuery({})).toEqual({
      page: 1, limit: 20, unreadOnly: false, q: undefined, category: undefined,
      excludeCategories: [], titles: [], excludeTitles: [], reschedule: false,
    });
  });

  it('stays lenient with page and limit like before, and caps a page at 100', () => {
    expect(parseNotificationListQuery({ page: 'x', limit: 'y' })).toMatchObject({ page: 1, limit: 20 });
    expect(parseNotificationListQuery({ page: '0', limit: '500' })).toMatchObject({ page: 1, limit: 100 });
    expect(parseNotificationListQuery({ page: '3', limit: '5' })).toMatchObject({ page: 3, limit: 5 });
  });

  it('reads the chip conditions the web sends', () => {
    expect(parseNotificationListQuery({
      q: '  Old Terrace  ',
      category: 'payment',
      excludeCategories: 'payment, blueprint',
      titles: 'Project Assigned|Auto-assigned as Lead|Project Assigned',
      excludeTitles: ' Ocular Visit Assigned |',
      reschedule: 'true',
      unreadOnly: 'true',
    })).toMatchObject({
      q: 'Old Terrace',
      category: 'payment',
      excludeCategories: ['payment', 'blueprint'],
      titles: ['Project Assigned', 'Auto-assigned as Lead'],
      excludeTitles: ['Ocular Visit Assigned'],
      reschedule: true,
      unreadOnly: true,
    });
  });

  it('refuses an unknown category and an over-long search', () => {
    expect(() => parseNotificationListQuery({ category: 'secret' })).toThrow('Invalid notification filters');
    expect(() => parseNotificationListQuery({ excludeCategories: 'payment,secret' })).toThrow('Invalid notification filters');
    expect(() => parseNotificationListQuery({ q: 'x'.repeat(101) })).toThrow('Invalid notification filters');
  });
});

describe('buildNotificationListFilter', () => {
  const query = (raw: Record<string, string> = {}) => parseNotificationListQuery(raw);

  it('always starts from the signed-in user only', () => {
    expect(buildNotificationListFilter(USER, query())).toEqual({ userId: USER });
    const filter = buildNotificationListFilter(USER, query({ category: 'payment' })) as { $and: unknown[] };
    expect(filter.$and[0]).toEqual({ userId: USER });
  });

  it('turns each chip condition into a MongoDB condition', () => {
    const filter = buildNotificationListFilter(USER, query({
      unreadOnly: 'true', category: 'appointment', excludeCategories: 'payment,blueprint',
      titles: 'Ocular Visit Assigned', excludeTitles: 'Project Assigned',
    })) as { $and: unknown[] };
    expect(filter.$and).toEqual([
      { userId: USER },
      { isRead: false },
      { category: 'appointment' },
      { category: { $nin: ['payment', 'blueprint'] } },
      { title: { $in: ['Ocular Visit Assigned'] } },
      { title: { $nin: ['Project Assigned'] } },
    ]);
  });

  it('keeps Reschedule to appointment notices that mention it in the title or message', () => {
    const filter = buildNotificationListFilter(USER, query({ reschedule: 'true' })) as { $and: Array<Record<string, unknown>> };
    expect(filter.$and[1]).toEqual({ category: 'appointment', $or: [{ title: /reschedule/i }, { message: /reschedule/i }] });
  });

  it('searches the title and message as plain text, case-insensitive', () => {
    const filter = buildNotificationListFilter(USER, query({ q: 'PRJ-2026 (1).*' })) as { $and: Array<{ $or: Array<{ title?: RegExp; message?: RegExp }> }> };
    const pattern = filter.$and[1]!.$or[0]!.title!;
    expect(pattern.flags).toBe('i');
    expect(pattern.test('Paid for prj-2026 (1).* today')).toBe(true);
    expect(pattern.test('PRJ-2026 (1)xx')).toBe(false);
    expect(filter.$and[1]!.$or[1]!.message).toEqual(pattern);
  });
});

describe('notification routes', () => {
  type Layer = { route?: { path: string; methods: Record<string, boolean> } };
  const routes = (router as unknown as { stack: Layer[] }).stack
    .filter((layer) => layer.route)
    .map((layer) => `${Object.keys(layer.route!.methods)[0]!.toUpperCase()} ${layer.route!.path}`);

  it('has the list, the one unread count, read and read-all', () => {
    expect(routes).toEqual(['GET /', 'GET /unread-count', 'PATCH /:id/read', 'PATCH /read-all']);
  });
});
