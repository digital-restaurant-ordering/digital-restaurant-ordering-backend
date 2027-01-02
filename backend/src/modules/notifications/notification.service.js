import pool from "../../config/database.js";

const STAFF_ROLES = ["admin", "manager", "cook", "server", "cashier", "driver"];

export async function createNotification(client, {
    userId, restaurantId = null, branchId = null, type, title, message, data = {}, eventKey
}) {
    if (!userId || !eventKey) throw new TypeError("A notification recipient and event key are required.");
    const { rows } = await client.query(
        `INSERT INTO notifications (user_id, restaurant_id, branch_id, type, title, message, data, event_key)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
         ON CONFLICT (user_id, event_key) DO NOTHING
         RETURNING id, user_id, restaurant_id, branch_id, type, title, message, data, read_at, created_at`,
        [userId, restaurantId, branchId, type, title, message, JSON.stringify(data), eventKey]
    );
    return rows[0] ?? null;
}

export async function createBranchStaffNotifications(client, {
    restaurantId, branchId, type, title, message, data = {}, eventKey, roles = STAFF_ROLES
}) {
    const { rows: recipients } = await client.query(
        `SELECT DISTINCT u.id AS user_id
         FROM restaurant_memberships rm
         JOIN users u ON u.id = rm.user_id
         JOIN restaurants r ON r.id = rm.restaurant_id AND r.status = 'active'
         JOIN branches b ON b.restaurant_id = r.id AND b.id = $2 AND b.status = 'active'
         WHERE rm.restaurant_id = $1 AND rm.status = 'active' AND rm.role = ANY($3::varchar[])
           AND ((rm.role = 'admin' AND (rm.branch_id IS NULL OR rm.branch_id = b.id))
                OR (rm.role <> 'admin' AND rm.branch_id = b.id))`,
        [restaurantId, branchId, roles]
    );
    const notifications = [];
    for (const recipient of recipients) {
        const notification = await createNotification(client, {
            userId: recipient.user_id, restaurantId, branchId, type, title, message, data,
            eventKey: `${eventKey}:user:${recipient.user_id}`
        });
        if (notification) notifications.push(notification);
    }
    return notifications;
}

export async function notifyOrderCustomer(client, { userId, restaurantId, branchId, orderId, orderNumber, type, title, message, eventKey, status, extraData = {} }) {
    const notification = await createNotification(client, {
        userId, restaurantId, branchId, type, title, message,
        data: { order_id: orderId, order_number: orderNumber, ...(branchId ? { branch_id: branchId } : {}), ...(status ? { status } : {}), ...extraData }, eventKey
    });
    return notification ? [notification] : [];
}

export async function listMyNotifications(firebaseUid, { read = "all", limit = 20, offset = 0 } = {}) {
    const filter = read === "read" ? "AND n.read_at IS NOT NULL" : read === "unread" ? "AND n.read_at IS NULL" : "";
    const params = [firebaseUid, limit, offset];
    const [list, count, unread] = await Promise.all([
        pool.query(
            `SELECT n.id, n.restaurant_id, n.branch_id, n.type, n.title, n.message, n.data,
                    n.read_at, n.created_at
             FROM notifications n JOIN users u ON u.id = n.user_id
             WHERE u.firebase_uid = $1 ${filter}
             ORDER BY n.created_at DESC, n.id DESC LIMIT $2 OFFSET $3`, params),
        pool.query(
            `SELECT COUNT(*)::int AS total FROM notifications n JOIN users u ON u.id = n.user_id
             WHERE u.firebase_uid = $1 ${filter}`, [firebaseUid]),
        pool.query(
            `SELECT COUNT(*)::int AS unread_count FROM notifications n JOIN users u ON u.id = n.user_id
             WHERE u.firebase_uid = $1 AND n.read_at IS NULL`, [firebaseUid])
    ]);
    return { notifications: list.rows, total: count.rows[0]?.total ?? 0, unread_count: unread.rows[0]?.unread_count ?? 0 };
}

export async function markNotificationRead(firebaseUid, notificationId) {
    const { rows } = await pool.query(
        `UPDATE notifications n SET read_at = COALESCE(n.read_at, NOW())
         FROM users u WHERE n.user_id = u.id AND u.firebase_uid = $1 AND n.id = $2
         RETURNING n.id, n.read_at`, [firebaseUid, notificationId]);
    return rows[0] ?? null;
}

export async function markAllNotificationsRead(firebaseUid) {
    const { rows } = await pool.query(
        `UPDATE notifications n SET read_at = NOW()
         FROM users u WHERE n.user_id = u.id AND u.firebase_uid = $1 AND n.read_at IS NULL
         RETURNING n.id`, [firebaseUid]);
    return rows.length;
}

