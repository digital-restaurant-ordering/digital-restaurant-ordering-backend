import {
    listMyNotifications, markAllNotificationsRead, markNotificationRead
} from "./notification.service.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const fail = (res, status, message) => res.status(status).json({ success: false, message });

export async function getNotifications(req, res, next) {
    const read = req.query.read ?? "all";
    const limit = req.query.limit === undefined ? 20 : Number(req.query.limit);
    const offset = req.query.offset === undefined ? 0 : Number(req.query.offset);
    if (!["all", "read", "unread"].includes(read)) return fail(res, 400, "read must be all, read, or unread.");
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return fail(res, 400, "limit must be an integer between 1 and 100.");
    if (!Number.isInteger(offset) || offset < 0) return fail(res, 400, "offset must be a non-negative integer.");
    try {
        const result = await listMyNotifications(req.user.uid, { read, limit, offset });
        return res.json({ success: true, notifications: result.notifications, unread_count: result.unread_count,
            pagination: { limit, offset, total: result.total } });
    } catch (error) { return next(error); }
}

export async function patchNotificationRead(req, res, next) {
    const { notificationId } = req.params;
    if (!UUID.test(notificationId ?? "")) return fail(res, 400, "A valid notification id is required.");
    try {
        const notification = await markNotificationRead(req.user.uid, notificationId);
        return notification ? res.json({ success: true, notification }) : fail(res, 404, "Notification not found.");
    } catch (error) { return next(error); }
}

export async function patchAllNotificationsRead(req, res, next) {
    try {
        const updated = await markAllNotificationsRead(req.user.uid);
        return res.json({ success: true, updated });
    } catch (error) { return next(error); }
}
