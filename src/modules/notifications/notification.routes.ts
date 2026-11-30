import { Router } from 'express';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { authenticate } from '../../middleware/auth.js';
import { Request, Response } from 'express';
import {
  countUnreadNotifications,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  parseNotificationListQuery,
} from './notification-list.js';

const router = Router();

// The current user's notifications. Search (q) and the page's chip conditions are applied before
// pagination (2026-11-30); see notification-list.ts.
router.get(
  '/',
  authenticate,
  asyncHandler(async (req: Request, res: Response) => {
    const query = parseNotificationListQuery(req.query);
    res.json({ success: true, data: await listNotifications(req.userId!, query) });
  }),
);

// The one unread count for the bell, the sidebar and the Notifications page.
router.get(
  '/unread-count',
  authenticate,
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: { unreadCount: await countUnreadNotifications(req.userId!) } });
  }),
);

// Mark notification as read
router.patch(
  '/:id/read',
  authenticate,
  asyncHandler(async (req: Request, res: Response) => {
    const { unreadCount } = await markNotificationRead(req.userId!, String(req.params.id));
    res.json({ success: true, data: { message: 'Marked as read', unreadCount } });
  }),
);

// Mark all as read
router.patch(
  '/read-all',
  authenticate,
  asyncHandler(async (req: Request, res: Response) => {
    const { marked, unreadCount } = await markAllNotificationsRead(req.userId!);
    res.json({ success: true, data: { message: 'All notifications marked as read', marked, unreadCount } });
  }),
);

export default router;
