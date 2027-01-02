import test from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL = "postgresql://test:test@127.0.0.1:1/test";
process.env.FIREBASE_PROJECT_ID ??= "test-project";
process.env.DOTENV_CONFIG_PATH = "NUL";

const [{ getMyOrderById, patchOrderStatus, postOrder }, { default: pool }] = await Promise.all([
    import("../../src/modules/orders/order.controller.js"),
    import("../../src/config/database.js")
]);
const { getMyOrders } = await import("../../src/modules/orders/order.controller.js");

const branchId = "018f47c2-7b2a-7cc3-8a9e-123456789abc";
const menuItemId = "018f47c2-7b2a-7cc3-8a9e-123456789abd";

function response() {
    return {
        statusCode: 200,
        body: null,
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; }
    };
}

const socketApp = {
    get(name) {
        assert.equal(name, "io");
        return { to: () => ({ emit() {} }) };
    }
};

test("rejects an invalid order before opening a database connection", async (t) => {
    const connect = t.mock.method(pool, "connect", async () => assert.fail("unexpected database connection"));
    const res = response();
    await postOrder({ body: { branch_id: branchId, order_type: "pickup", items: [] }, user: { uid: "customer" } }, res, assert.fail);
    assert.equal(res.statusCode, 400);
    assert.equal(connect.mock.callCount(), 0);
});

test("validates table QR token order type and rejects mixed table identifiers", async (t) => {
    const connect = t.mock.method(pool, "connect", async () => assert.fail("unexpected database connection"));
    const validToken = "018f47c2-7b2a-7cc3-8a9e-123456789abe";
    const badType = response();
    await postOrder({ body: { order_type: "pickup", table_qr_token: validToken, branch_id: branchId, items: [{ menu_item_id: menuItemId, quantity: 1 }] }, user: { uid: "customer" } }, badType, assert.fail);
    assert.equal(badType.statusCode, 400);
    const mixed = response();
    await postOrder({ body: { order_type: "dine_in", table_qr_token: validToken, table_id: validToken, items: [{ menu_item_id: menuItemId, quantity: 1 }] }, user: { uid: "customer" } }, mixed, assert.fail);
    assert.equal(mixed.statusCode, 400);
    assert.equal(connect.mock.callCount(), 0);
});

test("lists only the authenticated customer's orders with bounded pagination", async (t) => {
    const orders = [{ id: "order-id", order_number: "ORD-1", total: "10.50" }];
    const query = t.mock.method(pool, "query", async (sql, params) => {
        assert.match(sql, /WHERE u\.firebase_uid = \$1/);
        assert.match(sql, /LIMIT \$2 OFFSET \$3/);
        assert.deepEqual(params, ["firebase-customer", 10, 5]);
        return { rows: orders };
    });
    const res = response();
    await getMyOrders({ user: { uid: "firebase-customer" }, query: { limit: "10", offset: "5" } }, res, assert.fail);
    assert.deepEqual(res.body, { success: true, orders, pagination: { limit: 10, offset: 5 } });
    assert.equal(query.mock.callCount(), 1);
});

test("rejects an out-of-range order page before querying", async (t) => {
    const query = t.mock.method(pool, "query", async () => assert.fail("unexpected database query"));
    const res = response();
    await getMyOrders({ user: { uid: "firebase-customer" }, query: { limit: "101" } }, res, assert.fail);
    assert.equal(res.statusCode, 400);
    assert.equal(query.mock.callCount(), 0);
});

test("returns order details with their stored item and modifier snapshots", async (t) => {
    const orderId = "018f47c2-7b2a-7cc3-8a9e-123456789abd";
    const itemId = "018f47c2-7b2a-7cc3-8a9e-123456789abe";
    let call = 0;
    const query = t.mock.method(pool, "query", async (sql, params) => {
        call += 1;
        if (call === 1) {
            assert.match(sql, /u\.firebase_uid = \$1 AND o\.id = \$2/);
            assert.deepEqual(params, ["firebase-customer", orderId]);
        return { rows: [{ id: orderId, total: "10.50" }] };
        }
      if (call === 2) return { rows: [{ id: "payment-id", amount: "10.50", status: "pending", payment_method: "aba_qr", transaction_reference: "ABA-REF" }] };
      if (call === 3) return { rows: [{ id: itemId, item_name: "Noodles", quantity: 2, line_total: "10.50" }] };
        assert.match(sql, /WHERE oi\.order_id = \$1/);
        return { rows: [{ order_item_id: itemId, modifier_id: null, modifier_name: "Extra tofu", additional_price: "0.75" }] };
    });
    const res = response();
    await getMyOrderById({ params: { id: orderId }, user: { uid: "firebase-customer" } }, res, assert.fail);
    assert.equal(res.body.order.total, "10.50");
    assert.equal(res.body.order.payment.status, "pending");
    assert.equal(res.body.order.payment.transaction_reference, "ABA-REF");
    assert.deepEqual(res.body.order.items[0].modifiers, [{ id: null, name: "Extra tofu", additional_price: "0.75" }]);
    assert.equal(query.mock.callCount(), 4);
});

test("rejects malformed order ids without querying", async (t) => {
    const query = t.mock.method(pool, "query", async () => assert.fail("unexpected database query"));
    const res = response();
    await getMyOrderById({ params: { id: "not-a-uuid" }, user: { uid: "firebase-customer" } }, res, assert.fail);
    assert.equal(res.statusCode, 400);
    assert.equal(query.mock.callCount(), 0);
});

test("rejects an invalid staff status before opening a transaction", async (t) => {
    const connect = t.mock.method(pool, "connect", async () => assert.fail("unexpected database connection"));
    const res = response();
    await patchOrderStatus({ params: { id: "018f47c2-7b2a-7cc3-8a9e-123456789abc" }, body: { status: "refunded" }, user: { uid: "staff" } }, res, assert.fail);
    assert.equal(res.statusCode, 400);
    assert.equal(connect.mock.callCount(), 0);
});

test("lets an authorized cook advance an order and records history atomically", async (t) => {
    const orderId = "018f47c2-7b2a-7cc3-8a9e-123456789abc";
    const branchId = "018f47c2-7b2a-7cc3-8a9e-123456789abd";
    const statements = [];
    const client = {
        async query(sql, params = []) {
            const statement = sql.trim();
            if (statement.startsWith("INSERT INTO notifications")) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT DISTINCT u.id AS user_id")) return { rows: [] };
            statements.push(statement);
            if (statement === "BEGIN" || statement === "COMMIT") return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT id, branch_id, user_id, status FROM orders")) {
                assert.deepEqual(params, [orderId]);
                return { rowCount: 1, rows: [{ id: orderId, branch_id: branchId, status: "accepted" }] };
            }
            if (statement.includes("FROM restaurant_memberships rm")) {
                assert.deepEqual(params, ["firebase-cook", branchId]);
                return { rowCount: 1, rows: [{ user_id: "database-cook-id", role: "cook" }] };
            }
            if (statement.startsWith("UPDATE orders")) {
                assert.deepEqual(params, [orderId, "preparing", "accepted"]);
                return { rowCount: 1, rows: [{ id: orderId, branch_id: branchId, status: "preparing", order_number: "ORD-1", total: "10.50" }] };
            }
            if (statement.startsWith("INSERT INTO order_history")) {
                assert.deepEqual(params, [orderId, "database-cook-id", "preparing", "Started cooking"]);
                return { rowCount: 1, rows: [] };
            }
            assert.fail(`Unexpected SQL in status flow: ${statement}`);
        },
        release() { statements.push("RELEASE"); }
    };
    t.mock.method(pool, "connect", async () => client);

    const emitted = [];
    t.mock.method(pool, "query", async (_sql, params) => ({ rows: [{ uid: params[0][0] }] }));
    const roomSocket = { data: { user: { uid: "firebase-cook" } }, emit: (event, payload) => emitted.push({ event, payload }), leave: async () => {} };
    const res = response();
    await patchOrderStatus({
        params: { id: orderId }, body: { status: "preparing", note: "Started cooking" }, user: { uid: "firebase-cook" },
        app: { get: () => ({ in: (room) => ({ fetchSockets: async () => [{ ...roomSocket, emit: (event, payload) => emitted.push({ room, event, payload }) }] }) }) },
    }, res, assert.fail);
    assert.equal(res.body.order.status, "preparing");
    assert.deepEqual(emitted.map(({ room, event }) => [room, event]), [
        [`order:${orderId}`, "order:status_updated"],
        [`branch:${branchId}`, "order:status_updated"],
    ]);
    assert.equal(emitted[0].payload.branch_id, branchId);
    assert.deepEqual(emitted[0].payload, emitted[1].payload);
    assert.equal(statements.at(-2), "COMMIT");
    assert.equal(statements.at(-1), "RELEASE");
});

test("status authorization requires active exact-branch operational membership and preserves Admin and Manager access", async (t) => {
    const orderId = "018f47c2-7b2a-7cc3-8a9e-123456789abc";
    const orderBranch = "018f47c2-7b2a-7cc3-8a9e-123456789abd";
    const otherBranch = "018f47c2-7b2a-7cc3-8a9e-123456789abe";
    const scenarios = [
        { uid: "wide-cook", role: "cook", branch: null, next: "preparing", allowed: false },
        { uid: "wide-server", role: "server", branch: null, next: "accepted", allowed: false },
        { uid: "wide-cashier", role: "cashier", branch: null, next: "accepted", allowed: false },
        { uid: "assigned-cook", role: "cook", branch: orderBranch, next: "preparing", allowed: true },
        { uid: "wrong-branch-server", role: "server", branch: otherBranch, next: "accepted", allowed: false },
        { uid: "wide-admin", role: "admin", branch: null, next: "accepted", allowed: true },
        { uid: "assigned-admin", role: "admin", branch: orderBranch, next: "accepted", allowed: true },
        { uid: "other-branch-admin", role: "admin", branch: otherBranch, next: "accepted", allowed: false },
        { uid: "assigned-manager", role: "manager", branch: orderBranch, next: "preparing", allowed: true },
        { uid: "inactive-cashier", role: "cashier", branch: orderBranch, next: "accepted", active: false, allowed: false },
    ];

    for (const scenario of scenarios) {
        await t.test(`${scenario.uid} ${scenario.allowed ? "is authorized" : "is denied"}`, async (st) => {
            const client = {
                async query(sql) {
                    const statement = sql.trim();
            if (statement.startsWith("INSERT INTO notifications")) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT DISTINCT u.id AS user_id")) return { rows: [] };
                    if (statement === "BEGIN" || statement === "COMMIT" || statement === "ROLLBACK") return { rowCount: 0, rows: [] };
                    if (statement.startsWith("SELECT id, branch_id, user_id, status FROM orders")) {
                        return { rowCount: 1, rows: [{ id: orderId, branch_id: orderBranch, status: scenario.next === "preparing" ? "accepted" : "placed" }] };
                    }
                    if (statement.startsWith("SELECT 1 FROM payments WHERE order_id")) return { rowCount: 1, rows: [{ "?column?": 1 }] };
                    if (statement.includes("FROM restaurant_memberships rm")) {
                        assert.match(statement, /rm\.role = 'admin' AND \(rm\.branch_id IS NULL OR rm\.branch_id = b\.id\)/);
                        assert.match(statement, /rm\.role IN \('manager', 'cook', 'server', 'cashier'\) AND rm\.branch_id = b\.id/);
                        const exactScope = scenario.branch === orderBranch || (scenario.role === "admin" && scenario.branch === null);
                        return exactScope && scenario.active !== false
                            ? { rowCount: 1, rows: [{ user_id: "staff-db-id", role: scenario.role }] }
                            : { rowCount: 0, rows: [] };
                    }
                    if (statement.startsWith("UPDATE orders") || statement.startsWith("INSERT INTO order_history")) return { rowCount: 1, rows: [{ id: orderId }] };
                    assert.fail(`Unexpected SQL: ${statement}`);
                },
                release() {},
            };
            st.mock.method(pool, "connect", async () => client);
            let forwarded;
            await patchOrderStatus({
                params: { id: orderId },
                body: { status: scenario.next },
                user: { uid: scenario.uid },
                app: socketApp,
            }, response(), (error) => { forwarded = error; });
            assert.equal(Boolean(forwarded), !scenario.allowed);
            if (!scenario.allowed) assert.equal(forwarded.status, 403);
        });
    }
});

test("does not accept an order before any payment is confirmed", async (t) => {
    const statements = [];
    const client = {
        async query(sql) {
            const statement = sql.trim();
            if (statement.startsWith("INSERT INTO notifications")) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT DISTINCT u.id AS user_id")) return { rows: [] }; statements.push(statement);
            if (["BEGIN", "ROLLBACK"].includes(statement)) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT id, branch_id, user_id, status FROM orders")) {
                return { rowCount: 1, rows: [{ id: "018f47c2-7b2a-7cc3-8a9e-123456789abc", branch_id: branchId, status: "placed" }] };
            }
            if (statement.startsWith("SELECT 1 FROM payments WHERE order_id")) return { rowCount: 0, rows: [] };
            assert.fail(`Unexpected SQL: ${statement}`);
        },
        release() { statements.push("RELEASE"); }
    };
    t.mock.method(pool, "connect", async () => client);
    let forwarded;
    await patchOrderStatus({ params: { id: "018f47c2-7b2a-7cc3-8a9e-123456789abc" },
        body: { status: "accepted" }, user: { uid: "firebase-cashier" }, app: socketApp }, response(),
    (error) => { forwarded = error; });
    assert.equal(forwarded.status, 409);
    assert.match(forwarded.message, /payment has been confirmed/);
    assert.equal(statements.at(-2), "ROLLBACK");
});

test("allows the customer who placed an unaccepted order to cancel it", async (t) => {
    const orderId = "018f47c2-7b2a-7cc3-8a9e-123456789abc";
    const customerId = "customer-db-id";
    const statements = [];
    const client = {
        async query(sql, params = []) {
            const statement = sql.trim();
            if (statement.startsWith("INSERT INTO notifications")) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT DISTINCT u.id AS user_id")) return { rows: [] };
            statements.push(statement);
            if (statement === "BEGIN" || statement === "COMMIT") return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT id, branch_id, user_id, status FROM orders")) {
                return { rowCount: 1, rows: [{ id: orderId, branch_id: branchId, user_id: customerId, status: "placed" }] };
            }
            if (statement.includes("FROM users u")) {
                assert.deepEqual(params, ["firebase-customer", customerId]);
                return { rowCount: 1, rows: [{ user_id: customerId }] };
            }
            if (statement.startsWith("UPDATE orders")) return { rowCount: 1, rows: [{ id: orderId, status: "canceled" }] };
            if (statement.startsWith("INSERT INTO order_history")) {
                assert.deepEqual(params, [orderId, customerId, "canceled", null]);
                return { rowCount: 1, rows: [] };
            }
            if (statement.startsWith("INSERT INTO notifications")) return { rowCount: 0, rows: [] };
            assert.fail(`Unexpected SQL: ${statement}`);
        },
        release() {}
    };
    t.mock.method(pool, "connect", async () => client);
    const res = response();
    await patchOrderStatus({ params: { id: orderId }, body: { status: "canceled" }, user: { uid: "firebase-customer" }, app: socketApp }, res, assert.fail);
    assert.equal(res.body.order.status, "canceled");
    assert.equal(statements.at(-1), "COMMIT");
});

test("does not allow branch servers or cooks to cancel orders", async (t) => {
    for (const role of ["server", "cook"]) {
        await t.test(role, async (st) => {
            const client = {
                async query(sql) {
                    const statement = sql.trim();
            if (statement.startsWith("INSERT INTO notifications")) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT DISTINCT u.id AS user_id")) return { rows: [] };
                    if (["BEGIN", "ROLLBACK"].includes(statement)) return { rowCount: 0, rows: [] };
                    if (statement.startsWith("SELECT id, branch_id, user_id, status FROM orders")) {
                        return { rowCount: 1, rows: [{ id: "018f47c2-7b2a-7cc3-8a9e-123456789abc", branch_id: branchId, user_id: "customer-db-id", status: "accepted" }] };
                    }
                    if (statement.includes("FROM restaurant_memberships rm")) {
                        return { rowCount: 1, rows: [{ user_id: `${role}-db-id`, role }] };
                    }
                    assert.fail(`Unexpected SQL: ${statement}`);
                },
                release() {}
            };
            st.mock.method(pool, "connect", async () => client);
            let forwarded;
            await patchOrderStatus({ params: { id: "018f47c2-7b2a-7cc3-8a9e-123456789abc" }, body: { status: "canceled" }, user: { uid: `firebase-${role}` }, app: socketApp }, response(), (error) => { forwarded = error; });
            assert.equal(forwarded.status, 403);
        });
    }
});

test("rejects invalid order transitions and rolls back", async (t) => {
    const statements = [];
    const client = {
        async query(sql) {
            const statement = sql.trim();
            if (statement.startsWith("INSERT INTO notifications")) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT DISTINCT u.id AS user_id")) return { rows: [] };
            statements.push(statement);
            if (statement.startsWith("SELECT id, branch_id, user_id, status FROM orders")) {
                return { rowCount: 1, rows: [{ id: "order-id", branch_id: "branch-id", status: "placed" }] };
            }
            return { rowCount: 0, rows: [] };
        },
        release() { statements.push("RELEASE"); }
    };
    t.mock.method(pool, "connect", async () => client);
    let forwarded;
    await patchOrderStatus({ params: { id: "018f47c2-7b2a-7cc3-8a9e-123456789abc" }, body: { status: "ready" }, user: { uid: "firebase-cook" } }, response(), (error) => { forwarded = error; });
    assert.equal(forwarded.status, 409);
    assert.equal(statements.at(-2), "ROLLBACK");
    assert.equal(statements.at(-1), "RELEASE");
});

test("rolls back when the authenticated customer has not synchronized a profile", async (t) => {
    const statements = [];
    const client = {
        async query(sql) {
            statements.push(sql.trim());
            if (sql.includes("FROM users")) return { rowCount: 0, rows: [] };
            return { rowCount: 0, rows: [] };
        },
        release() { statements.push("RELEASE"); }
    };
    t.mock.method(pool, "connect", async () => client);

    let forwarded;
    await postOrder({
        body: {
            branch_id: branchId,
            order_type: "pickup",
            items: [{ menu_item_id: menuItemId, quantity: 1 }]
        },
        user: { uid: "customer-without-profile" }
    }, response(), (error) => { forwarded = error; });

    assert.equal(forwarded.status, 404);
    assert.equal(statements[0], "BEGIN");
    assert.equal(statements[2], "ROLLBACK");
    assert.equal(statements.at(-1), "RELEASE");
});

test("rolls back a dine-in order when its table QR token is invalid or inactive", async (t) => {
    const statements = [];
    const client = {
        async query(sql) {
            const statement = sql.trim();
            if (statement.startsWith("INSERT INTO notifications")) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT DISTINCT u.id AS user_id")) return { rows: [] };
            statements.push(statement);
            if (statement === "BEGIN" || statement === "ROLLBACK") return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT id FROM users")) return { rowCount: 1, rows: [{ id: "database-user-id" }] };
            if (statement.includes("FROM restaurant_tables t")) return { rowCount: 0, rows: [] };
            assert.fail(`Unexpected SQL: ${statement}`);
        },
        release() { statements.push("RELEASE"); }
    };
    t.mock.method(pool, "connect", async () => client);
    const { createOrder } = await import("../../src/modules/orders/order.service.js");
    await assert.rejects(
        createOrder({ firebaseUid: "firebase-customer", branchId: null, tableId: null,
            tableQrToken: "018f47c2-7b2a-7cc3-8a9e-123456789abe", orderType: "dine_in",
            deliveryAddress: null, customerNote: null, items: [{ menu_item_id: menuItemId, quantity: 1 }] }),
        (error) => error.status === 400 && /invalid or inactive/.test(error.message)
    );
    assert.equal(statements.at(-2), "ROLLBACK");
    assert.equal(statements.at(-1), "RELEASE");
});

test("creates an order from database prices and commits its item and modifier snapshots", async (t) => {
    const orderId = "018f47c2-7b2a-7cc3-8a9e-123456789abd";
    const orderItemId = "018f47c2-7b2a-7cc3-8a9e-123456789abe";
    const modifierId = "018f47c2-7b2a-7cc3-8a9e-123456789abf";
    const statements = [];
    const client = {
        async query(sql, params = []) {
            const statement = sql.trim();
            if (statement.startsWith("INSERT INTO notifications")) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT DISTINCT u.id AS user_id")) return { rows: [] };
            statements.push(statement);
            if (statement === "BEGIN" || statement === "COMMIT") return { rowCount: 0, rows: [] };
            if (statement.includes("FROM users")) return { rowCount: 1, rows: [{ id: "database-user-id" }] };
            if (statement.includes("FROM branches b")) return { rowCount: 1, rows: [{ id: branchId }] };
            if (statement.startsWith("SELECT DISTINCT u.id AS user_id")) return { rows: [] };
            if (statement.includes("FROM menu_items mi")) {
                return { rowCount: 1, rows: [{ menu_item_id: menuItemId, item_name: "Noodles", unit_price: "4.50", currency: "USD", is_available: true }] };
            }
            if (statement.includes("FROM modifiers m")) {
                return { rowCount: 1, rows: [{ id: modifierId, menu_item_id: menuItemId, name: "Extra tofu", additional_price: "0.75", currency: "USD" }] };
            }
            if (statement.startsWith("INSERT INTO orders")) {
                assert.equal(params[1], "database-user-id");
                assert.equal(params[5], "USD");
                return { rowCount: 1, rows: [{ id: orderId, order_number: "ORD-test", status: "placed", order_type: "pickup", currency: "USD" }] };
            }
            if (statement.startsWith("INSERT INTO order_items")) {
                assert.equal(params[3], "4.50");
                assert.equal(params[4], 2);
                assert.equal(params[5], "10.50");
                return { rowCount: 1, rows: [{ id: orderItemId, item_name: "Noodles", unit_price: "4.50", quantity: 2, line_total: "10.50" }] };
            }
            if (statement.startsWith("INSERT INTO order_item_modifiers")) {
                assert.deepEqual(params, [orderItemId, modifierId, "Extra tofu", "0.75"]);
                return { rowCount: 1, rows: [{ id: "snapshot-id" }] };
            }
            if (statement.startsWith("UPDATE orders")) {
                assert.equal(params[1], "10.50");
                return { rowCount: 1, rows: [{ subtotal: "10.50", tax_amount: "0.00", service_charge: "0.00", discount_amount: "0.00", total: "10.50" }] };
            }
            if (statement.startsWith("INSERT INTO order_history")) {
                assert.deepEqual(params, [orderId, "database-user-id", "Customer placed order"]);
                return { rowCount: 1, rows: [] };
            }
            assert.fail(`Unexpected SQL in order flow: ${statement}`);
        },
        release() { statements.push("RELEASE"); }
    };
    t.mock.method(pool, "connect", async () => client);

    const res = response();
    await postOrder({
        body: {
            branch_id: branchId,
            order_type: "pickup",
            items: [{ menu_item_id: menuItemId, quantity: 2, modifier_ids: [modifierId] }]
        },
        user: { uid: "firebase-customer" },
        app: socketApp
    }, res, assert.fail);

    assert.equal(res.statusCode, 201);
    assert.equal(res.body.order.subtotal, "10.50");
    assert.equal(res.body.order.total, "10.50");
    assert.deepEqual(res.body.order.items, [{ id: orderItemId, item_name: "Noodles", unit_price: "4.50", quantity: 2, line_total: "10.50" }]);
    assert.equal(statements.at(-2), "COMMIT");
    assert.equal(statements.at(-1), "RELEASE");
});


test("a Socket.IO emit failure does not turn a committed order status update into an API error", async (t) => {
    const orderId = "018f47c2-7b2a-7cc3-8a9e-123456789abc";
    const branchId = "018f47c2-7b2a-7cc3-8a9e-123456789abd";
    const statements = [];
    const client = {
        async query(sql, params = []) {
            const statement = sql.trim();
            if (statement.startsWith("INSERT INTO notifications")) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT DISTINCT u.id AS user_id")) return { rows: [] };
            statements.push(statement);
            if (statement === "BEGIN" || statement === "COMMIT" || statement === "ROLLBACK") return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT id, branch_id, user_id, status FROM orders")) {
                return { rowCount: 1, rows: [{ id: orderId, branch_id: branchId, status: "accepted" }] };
            }
            if (statement.includes("FROM restaurant_memberships rm")) {
                return { rowCount: 1, rows: [{ user_id: "database-cook-id", role: "cook" }] };
            }
            if (statement.startsWith("UPDATE orders")) {
                return { rowCount: 1, rows: [{
                    id: orderId, branch_id: branchId, order_number: "ORD-1",
                    status: "preparing", updated_at: "2026-12-29T10:00:00Z"
                }] };
            }
            if (statement.startsWith("INSERT INTO order_history")) return { rowCount: 1, rows: [] };
            assert.fail(`unexpected SQL: ${statement}`);
        },
        release() {}
    };
    t.mock.method(pool, "connect", async () => client);
    const res = response();
    await patchOrderStatus({
        params: { id: orderId },
        body: { status: "preparing" },
        user: { uid: "firebase-cook" },
        app: { get() { throw new Error("socket server unavailable"); } }
    }, res, assert.fail);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.order.status, "preparing");
    assert.equal(statements.at(-1), "COMMIT");
});
