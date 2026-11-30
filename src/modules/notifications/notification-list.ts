import { Types } from 'mongoose';
import { z } from 'zod';
import { Notification } from '../../models/index.js';
import { NotificationCategory } from '../../utils/constants.js';
import { AppError, ErrorCode } from '../../utils/appError.js';

/**
 * Notification history (2026-11-30). Search and the Notifications page chips are applied here,
 * BEFORE pagination, so every older notice stays reachable (the page used to filter only the
 * newest 100 in the browser).
 *
 * The web's lib/notification-filters.ts owns what each chip means for each role and sends it as
 * these generic conditions. They only ever narrow the signed-in user's own notices: every query is
 * scoped to `userId`, so no filter can reach another user's notifications.
 */
export const NOTIFICATION_PAGE_MAX = 100;
const NOTIFICATION_PAGE_DEFAULT = 20;
/** Titles may contain commas, so title lists are separated by "|". */
const TITLE_SEPARATOR = '|';

const CATEGORY_VALUES = Object.values(NotificationCategory) as [NotificationCategory, ...NotificationCategory[]];

const flag = z.enum(['true', 'false']).optional().transform((value) => value === 'true');

const categoryList = z
  .string()
  .max(200)
  .optional()
  .transform((value) => (value ? value.split(',').map((item) => item.trim()).filter(Boolean) : []))
  .pipe(z.array(z.enum(CATEGORY_VALUES)).max(CATEGORY_VALUES.length));

const titleList = z
  .string()
  .max(4000)
  .optional()
  .transform((value) => (value ? [...new Set(value.split(TITLE_SEPARATOR).map((item) => item.trim()).filter(Boolean))] : []))
  .pipe(z.array(z.string().max(120)).max(50));

export const notificationListQuerySchema = z.object({
  // Lenient like before: a bad page falls back to 1, a bad limit to 20, and the limit is capped at 100.
  page: z.coerce.number().int().catch(1).transform((value) => Math.max(1, value)),
  limit: z.coerce.number().int().catch(NOTIFICATION_PAGE_DEFAULT)
    .transform((value) => Math.min(NOTIFICATION_PAGE_MAX, Math.max(1, value))),
  unreadOnly: flag,
  q: z.string().trim().max(100).optional().transform((value) => value || undefined),
  category: z.enum(CATEGORY_VALUES).optional(),
  excludeCategories: categoryList,
  titles: titleList,
  excludeTitles: titleList,
  reschedule: flag,
});

export type NotificationListQuery = z.output<typeof notificationListQuerySchema>;

export function parseNotificationListQuery(raw: unknown): NotificationListQuery {
  const parsed = notificationListQuerySchema.safeParse(raw ?? {});
  if (!parsed.success) {
    throw AppError.badRequest('Invalid notification filters', ErrorCode.VALIDATION_ERROR, {
      errors: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
    });
  }
  return parsed.data;
}

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The MongoDB filter for one user's notices: their own only, then each requested condition. */
export function buildNotificationListFilter(userId: string, query: NotificationListQuery): Record<string, unknown> {
  const conditions: Record<string, unknown>[] = [{ userId }];
  if (query.unreadOnly) conditions.push({ isRead: false });
  if (query.category) conditions.push({ category: query.category });
  if (query.excludeCategories.length) conditions.push({ category: { $nin: query.excludeCategories } });
  if (query.titles.length) conditions.push({ title: { $in: query.titles } });
  if (query.excludeTitles.length) conditions.push({ title: { $nin: query.excludeTitles } });
  // Reschedule chip: an appointment notice that mentions a reschedule (it also stays under Appointments).
  if (query.reschedule) {
    conditions.push({ category: NotificationCategory.APPOINTMENT, $or: [{ title: /reschedule/i }, { message: /reschedule/i }] });
  }
  if (query.q) {
    const pattern = new RegExp(escapeRegex(query.q), 'i');
    conditions.push({ $or: [{ title: pattern }, { message: pattern }] });
  }
  return conditions.length === 1 ? conditions[0]! : { $and: conditions };
}

/** The one unread count the bell, the sidebar and the Notifications page all show. */
export function countUnreadNotifications(userId: string) {
  return Notification.countDocuments({ userId, isRead: false });
}

export async function listNotifications(userId: string, query: NotificationListQuery) {
  const filter = buildNotificationListFilter(userId, query);
  const [items, total, unreadCount] = await Promise.all([
    // _id breaks createdAt ties (notices sent to a whole role in the same millisecond), so no notice
    // repeats or goes missing between pages.
    Notification.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip((query.page - 1) * query.limit)
      .limit(query.limit)
      .lean(),
    Notification.countDocuments(filter),
    countUnreadNotifications(userId),
  ]);
  return { items, total, page: query.page, limit: query.limit, hasMore: query.page * query.limit < total, unreadCount };
}

/** Marks one of the user's own notices read; another user's id or an unknown id is "not found". */
export async function markNotificationRead(userId: string, notificationId: string) {
  if (!Types.ObjectId.isValid(notificationId)) throw AppError.notFound('Notification not found');
  const updated = await Notification.findOneAndUpdate({ _id: notificationId, userId }, { isRead: true });
  if (!updated) throw AppError.notFound('Notification not found');
  return { unreadCount: await countUnreadNotifications(userId) };
}

export async function markAllNotificationsRead(userId: string) {
  const result = await Notification.updateMany({ userId, isRead: false }, { isRead: true });
  return { marked: result.modifiedCount, unreadCount: await countUnreadNotifications(userId) };
}
