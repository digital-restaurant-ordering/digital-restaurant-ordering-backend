import test from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL ??= "postgresql://test:test@127.0.0.1:1/test";
process.env.FIREBASE_PROJECT_ID ??= "notification-tests";
process.env.DOTENV_CONFIG_PATH = "NUL";

const [{ createNotification, createBranchStaffNotifications, listMyNotifications,
    markNotificationRead, markAllNotificationsRead }, { default: pool }, { getNotifications,
    patchNotificationRead, patchAllNotificationsRead }, { emitUserNotifications }] = await Promise.all([
    import("../../src/modules/notifications/notification.service.js"),
    import("../../src/config/database.js"),
    import("../../src/modules/notifications/notification.controller.js"),
    import("../../src/realtime/socket.js")
]);

const notification = { id: "e1000000-0000-4000-8000-000000000001", user_id: "user-a", restaurant_id: "restaurant-a",
    branch_id: "branch-a", type: "order.created", title: "New order", message: "Order placed.",
    data: { order_id: "order-a" }, read_at: null, created_at: "2027-01-01T00:00:00Z" };

function response() {
    return { code: 200, body: null, status(code) { this.code = code; return this; },
        json(body) { this.body = body; return this; } };
}

test("notification creation is persistent, scoped and idempotent by recipient event key", async () => {
    const statements = [];
    const client = { async query(sql, params) {
        statements.push({ sql, params });
        return { rows: statements.length === 1 ? [notification] : [] };
    } };
    const created = await createNotification(client, { userId: "user-a", restaurantId: "restaurant-a",
        branchId: "branch-a", type: "order.created", title: "New order", message: "Order placed.",
        data: { order_id: "order-a" }, eventKey: "order:order-a:created" });
    const duplicate = await createNotification(client, { userId: "user-a", type: "order.created",
        title: "New order", message: "Order placed.", eventKey: "order:order-a:created" });
    assert.equal(created.id, notification.id);
    assert.equal(duplicate, null);
    assert.match(statements[0].sql, /ON CONFLICT \(user_id, event_key\) DO NOTHING/);
    assert.deepEqual(statements[0].params.slice(0, 3), ["user-a", "restaurant-a", "branch-a"]);
});

test("branch recipient selection includes restaurant-wide Admins, assigned Managers, and assigned operational staff only", async () => {
    const statements = [];
    const recipients = ["admin-global", "manager-branch", "cook-branch", "cashier-branch"];
    const client = { async query(sql, params) {
        statements.push({ sql, params });
        if (sql.includes("SELECT DISTINCT u.id AS user_id")) return { rows: recipients.map((user_id) => ({ user_id })) };
        return { rows: [{ ...notification, user_id: params[0] }] };
    } };
    const created = await createBranchStaffNotifications(client, { restaurantId: "restaurant-a", branchId: "branch-a",
        type: "order.created", title: "New order", message: "Order placed.", eventKey: "order:a:created",
        roles: ["admin", "manager", "cook", "cashier"] });
    assert.equal(created.length, recipients.length);
    const recipientQuery = statements[0];
    assert.match(recipientQuery.sql, /rm\.role = 'admin' AND \(rm\.branch_id IS NULL OR rm\.branch_id = b\.id\)/);
    assert.match(recipientQuery.sql, /rm\.branch_id = b\.id/);
    assert.match(recipientQuery.sql, /rm\.status = 'active'/);
    assert.deepEqual(recipientQuery.params, ["restaurant-a", "branch-a", ["admin", "manager", "cook", "cashier"]]);
    assert.deepEqual(statements.slice(1).map(({ params }) => params[0]), recipients);
});

test("notification reads are always scoped to the authenticated user's backend identity", async (t) => {
    const calls = [];
    t.mock.method(pool, "query", async (sql, params) => {
        calls.push({ sql, params });
        if (sql.includes("COUNT(*)::int AS unread_count")) return { rows: [{ unread_count: 4 }] };
        if (sql.includes("COUNT(*)::int AS total")) return { rows: [{ total: 3 }] };
        if (sql.startsWith("UPDATE notifications n SET read_at = NOW()")) return { rows: [{ id: "a" }, { id: "b" }] };
        if (sql.startsWith("UPDATE notifications")) return { rows: [{ id: notification.id, read_at: "now" }] };
        return { rows: [notification] };
    });
    const listed = await listMyNotifications("uid-customer-a", { read: "unread", limit: 10, offset: 20 });
    assert.equal(listed.unread_count, 4);
    assert.equal(listed.total, 3);
    assert.equal(listed.notifications.length, 1);
    assert.match(calls[0].sql, /u\.firebase_uid = \$1 AND n\.read_at IS NULL/);
    assert.deepEqual(calls[0].params, ["uid-customer-a", 10, 20]);
    const marked = await markNotificationRead("uid-customer-a", notification.id);
    assert.equal(marked.id, notification.id);
    assert.match(calls[3].sql, /u\.firebase_uid = \$1 AND n\.id = \$2/);
    assert.deepEqual(calls[3].params, ["uid-customer-a", notification.id]);
    assert.equal(await markAllNotificationsRead("uid-customer-a"), 2);
    assert.match(calls[4].sql, /u\.firebase_uid = \$1 AND n\.read_at IS NULL/);
});

test("notification API validates pagination and returns read filter, unread count, and totals", async (t) => {
    t.mock.method(pool, "query", async (sql) => {
        if (sql.includes("COUNT(*)::int AS unread_count")) return { rows: [{ unread_count: 6 }] };
        if (sql.includes("COUNT(*)::int AS total")) return { rows: [{ total: 2 }] };
        return { rows: [notification] };
    });
    const res = response();
    await getNotifications({ user: { uid: "uid-customer-a" }, query: { read: "read", limit: "5", offset: "10" } }, res, assert.fail);
    assert.equal(res.body.success, true);
    assert.equal(res.body.unread_count, 6);
    assert.deepEqual(res.body.pagination, { limit: 5, offset: 10, total: 2 });
    const invalid = response();
    await getNotifications({ user: { uid: "uid-a" }, query: { read: "sometimes", limit: "101" } }, invalid, assert.fail);
    assert.equal(invalid.code, 400);
});

test("read-one hides another user's notification and read-all updates only the caller's unread rows", async (t) => {
    const calls = [];
    t.mock.method(pool, "query", async (sql, params) => {
        calls.push({ sql, params });
        if (sql.startsWith("UPDATE notifications n SET read_at = COALESCE")) return { rows: [] };
        if (sql.startsWith("UPDATE notifications n SET read_at = NOW()")) return { rows: [{ id: "a" }] };
        return { rows: [] };
    });
    const missing = response();
    await patchNotificationRead({ user: { uid: "uid-customer-b" }, params: { notificationId: notification.id } }, missing, assert.fail);
    assert.equal(missing.code, 404);
    const all = response();
    await patchAllNotificationsRead({ user: { uid: "uid-customer-b" } }, all, assert.fail);
    assert.deepEqual(all.body, { success: true, updated: 1 });
    assert.deepEqual(calls[0].params, ["uid-customer-b", notification.id]);
    assert.deepEqual(calls[1].params, ["uid-customer-b"]);
});

test("realtime notifications emit to each persisted recipient's private room only", async () => {
    const emitted = [];
    const io = { to(room) { return { emit(event, payload) { emitted.push({ room, event, payload }); } }; } };
    assert.equal(await emitUserNotifications(io, [notification,
        { ...notification, id: "notification-b", user_id: "user-b" }]), 2);
    assert.deepEqual(emitted.map(({ room }) => room), ["user:user-a", "user:user-b"]);
    assert.ok(emitted.every(({ event, payload }) => event === "notification:new" && !("user_id" in payload)));
});
