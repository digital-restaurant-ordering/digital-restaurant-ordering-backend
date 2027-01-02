import test from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL = "postgresql://test:test@127.0.0.1:1/test";
process.env.FIREBASE_PROJECT_ID = "payment-module-tests";
process.env.DOTENV_CONFIG_PATH = "NUL";

const [{ default: pool }, service, controller, { default: routes }, { authenticate }] = await Promise.all([
    import("../../src/config/database.js"),
    import("../../src/modules/payments/payment.service.js"),
    import("../../src/modules/payments/payment.controller.js"),
    import("../../src/modules/payments/payment.routes.js"),
    import("../../src/middleware/authenticate.js")
]);

const orderId = "018f47c2-7b2a-7cc3-8a9e-123456789abc";
const paymentId = "018f47c2-7b2a-7cc3-8a9e-123456789abd";
const branchId = "018f47c2-7b2a-7cc3-8a9e-123456789abe";
const userId = "018f47c2-7b2a-7cc3-8a9e-123456789abf";

function response() {
    return { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
}

function activeOrder() {
    return { id: orderId, branch_id: branchId, user_id: userId, restaurant_id: "restaurant-id",
        status: "placed", total: "12.50", currency: "USD", branch_status: "active",
        restaurant_status: "active", aba_qr_image_url: "/aba/qr.png", aba_account_name: "Cafe" };
}

test("payment endpoints require authentication", () => {
    for (const method of ["post", "get"]) {
        const routesWithMethod = routes.stack.filter((layer) => layer.route?.methods[method]);
        assert.ok(routesWithMethod.length);
        for (const route of routesWithMethod) {
            if (route.route.path === "/aba-qr") {
                assert.equal(method, "get");
                assert.notEqual(route.route.stack[0].handle, authenticate);
            } else {
                assert.equal(route.route.stack[0].handle, authenticate);
            }
        }
    }
});

async function listPendingScenario(t, payments, expectedCount) {
    const listSql = [];
    const order = { id: orderId, branch_id: branchId, order_number: "ORD-P", order_type: "dine_in",
        status: "placed", currency: "USD", total: "12.50", created_at: "2027-01-01T00:00:00Z", customer_name: "Customer" };
    const newest = [...payments].sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))[0];
    const eligible = newest?.status === "pending" ? [{ ...order, payment_id: newest.id, payment_method: newest.payment_method,
        payment_status: newest.status, payment_amount: newest.amount, payment_currency: "USD", payment_created_at: newest.created_at }] : [];
    t.mock.method(pool, "query", async (sql, params) => {
        if (sql.includes("FROM branches b JOIN restaurants")) return { rows: [{ id: branchId, restaurant_id: "restaurant-id", name: "Test", user_id: userId, role: "cashier" }] };
        if (sql.includes("SELECT COUNT(*)::int")) {
            assert.match(sql, /o\.status = 'placed' AND p\.status = 'pending'/);
            assert.deepEqual(params, [branchId, true]);
            return { rows: [{ total: eligible.length }] };
        }
        assert.match(sql, /o\.status = 'placed' AND p\.status = 'pending'/);
        assert.match(sql, /ORDER BY p\.created_at DESC, p\.id DESC LIMIT 1/);
        assert.deepEqual(params, [branchId, 20, 0, true]);
        listSql.push(sql);
        return { rows: eligible };
    });
    const result = await service.listBranchPaymentOrders({ firebaseUid: "firebase-cashier", branchId, limit: 20, offset: 0, pendingOnly: true });
    assert.equal(result.orders.length, expectedCount);
    assert.equal(result.total, expectedCount);
    assert.equal(listSql.length, 1);
    if (expectedCount) assert.equal(result.orders[0].payment_status, "pending");
}

test("pending-payment list excludes an order with no payment record", async (t) => {
    await listPendingScenario(t, [], 0);
});

test("pending-payment list includes a pending ABA QR payment for cashier verification", async (t) => {
    await listPendingScenario(t, [{ id: paymentId, status: "pending", payment_method: "aba_qr", amount: "12.50", created_at: "2027-01-01T00:00:00Z" }], 1);
});

test("pending-payment list excludes failed and rejected payment records", async (t) => {
    await t.test("failed", (st) => listPendingScenario(st, [{ id: paymentId, status: "failed", payment_method: "aba_qr", amount: "12.50", created_at: "2027-01-01T00:00:00Z" }], 0));
    await t.test("rejected", (st) => listPendingScenario(st, [{ id: paymentId, status: "rejected", payment_method: "aba_qr", amount: "12.50", created_at: "2027-01-01T00:00:00Z" }], 0));
});

test("pending-payment list excludes confirmed and refunded payments", async (t) => {
    await t.test("paid", (st) => listPendingScenario(st, [{ id: paymentId, status: "paid", payment_method: "aba_qr", amount: "12.50", created_at: "2027-01-01T00:00:00Z" }], 0));
    await t.test("refunded", (st) => listPendingScenario(st, [{ id: paymentId, status: "refunded", payment_method: "aba_qr", amount: "12.50", created_at: "2027-01-01T00:00:00Z" }], 0));
});

test("pending-payment list chooses the newest payment record and returns each order once", async (t) => {
    await t.test("newer failed record suppresses stale pending record", (st) => listPendingScenario(st, [
        { id: "old-pending", status: "pending", payment_method: "aba_qr", amount: "12.50", created_at: "2027-01-01T00:00:00Z" },
        { id: paymentId, status: "failed", payment_method: "aba_qr", amount: "12.50", created_at: "2027-01-02T00:00:00Z" }
    ], 0));
    await t.test("newer pending record is the only order result", (st) => listPendingScenario(st, [
        { id: "old-pending", status: "failed", payment_method: "aba_qr", amount: "12.50", created_at: "2027-01-01T00:00:00Z" },
        { id: paymentId, status: "pending", payment_method: "aba_qr", amount: "12.50", created_at: "2027-01-02T00:00:00Z" }
    ], 1));
});

test("repeated payment recording returns the existing pending record without inserting a duplicate", async (t) => {
    const statements = [];
    const pending = { id: paymentId, order_id: orderId, amount: "12.50", currency: "USD",
        payment_method: "cash", status: "pending", created_at: "2026-12-30T00:00:00Z" };
    const client = {
        async query(sql) {
            const statement = sql.trim();
            if (statement.startsWith("INSERT INTO notifications")) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT DISTINCT u.id AS user_id")) return { rows: [] }; statements.push(statement);
            if (["BEGIN", "COMMIT"].includes(statement)) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT o.id, o.branch_id")) return { rows: [activeOrder()] };
            if (statement.startsWith("SELECT u.id AS user_id")) return { rows: [{ user_id: userId, is_customer: true, staff_role: null }] };
            if (statement.startsWith("SELECT * FROM payments WHERE order_id")) return { rows: [pending] };
            assert.fail(`Unexpected SQL: ${statement}`);
        },
        release() { statements.push("RELEASE"); }
    };
    t.mock.method(pool, "connect", async () => client);
    const first = await service.recordPayment({ firebaseUid: "firebase-customer", orderId, paymentMethod: "cash" });
    const second = await service.recordPayment({ firebaseUid: "firebase-customer", orderId, paymentMethod: "cash" });
    assert.equal(first.id, paymentId);
    assert.equal(second.id, paymentId);
    assert.equal(statements.some((sql) => sql.startsWith("INSERT INTO payments")), false);
});

test("cash payment confirmation updates payment and accepts the order in one transaction", async (t) => {
    const statements = [];
    const item = { id: "item-id", item_name: "Soup", quantity: 1, line_total: "12.50" };
    const client = {
        async query(sql, params = []) {
            const statement = sql.trim();
            if (statement.startsWith("INSERT INTO notifications")) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT DISTINCT u.id AS user_id")) return { rows: [] }; statements.push(statement);
            if (["BEGIN", "COMMIT"].includes(statement)) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT order_id FROM payments")) return { rows: [{ order_id: orderId }] };
            if (statement.startsWith("SELECT o.id, o.branch_id")) return { rows: [activeOrder()] };
            if (statement.startsWith("SELECT * FROM payments WHERE id")) return { rows: [{ id: paymentId, order_id: orderId,
                amount: "12.50", currency: "USD", payment_method: "cash", status: "pending" }] };
            if (statement.startsWith("SELECT u.id AS user_id")) return { rows: [{ user_id: "cashier-id", is_customer: false, staff_role: "cashier" }] };
            if (statement.startsWith("UPDATE payments SET status = 'paid'")) {
                assert.deepEqual(params, [paymentId, "cashier-id", "cash_received", "Cash counted", null]);
                return { rowCount: 1, rows: [{ id: paymentId, order_id: orderId, amount: "12.50", currency: "USD",
                    payment_method: "cash", status: "paid", verification_method: "cash_received",
                    verification_note: "Cash counted", verified_by: "cashier-id", paid_at: "2026-12-30T00:00:00Z" }] };
            }
            if (statement.startsWith("UPDATE orders SET status = 'accepted'")) {
                assert.ok(statements.some((sql) => sql.startsWith("UPDATE payments SET status = 'paid'")));
                return { rowCount: 1, rows: [{ id: orderId, branch_id: branchId, order_number: "ORD-1",
                    order_type: "dine_in", status: "accepted", currency: "USD", total: "12.50" }] };
            }
            if (statement.startsWith("INSERT INTO order_history")) return { rowCount: 1, rows: [] };
            if (statement.startsWith("SELECT id, menu_item_id, kitchen_station_id")) return { rows: [item] };
            if (statement.startsWith("SELECT oim.order_item_id")) return { rows: [] };
            assert.fail(`Unexpected SQL: ${statement}`);
        },
        release() { statements.push("RELEASE"); }
    };
    t.mock.method(pool, "connect", async () => client);
    const result = await service.confirmPayment({ firebaseUid: "firebase-cashier", paymentId,
        verificationMethod: "cash_received", note: "Cash counted" });
    assert.equal(result.payment.status, "paid");
    assert.equal(result.order.status, "accepted");
    assert.equal(result.order.items[0].item_name, "Soup");
    assert.equal(statements.at(-2), "COMMIT");
    assert.equal(statements.at(-1), "RELEASE");
});

test("ABA QR cannot be confirmed using a customer screenshot or cash verification", async (t) => {
    const statements = [];
    const client = {
        async query(sql) {
            const statement = sql.trim();
            if (statement.startsWith("INSERT INTO notifications")) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT DISTINCT u.id AS user_id")) return { rows: [] }; statements.push(statement);
            if (["BEGIN", "ROLLBACK"].includes(statement)) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT order_id FROM payments")) return { rows: [{ order_id: orderId }] };
            if (statement.startsWith("SELECT o.id, o.branch_id")) return { rows: [activeOrder()] };
            if (statement.startsWith("SELECT * FROM payments WHERE id")) return { rows: [{ id: paymentId, order_id: orderId,
                amount: "12.50", currency: "USD", payment_method: "aba_qr", status: "pending" }] };
            if (statement.startsWith("SELECT u.id AS user_id")) return { rows: [{ user_id: "cashier-id", is_customer: false, staff_role: "cashier" }] };
            assert.fail(`Unexpected SQL: ${statement}`);
        },
        release() { statements.push("RELEASE"); }
    };
    t.mock.method(pool, "connect", async () => client);
    await assert.rejects(service.confirmPayment({ firebaseUid: "firebase-cashier", paymentId,
        verificationMethod: "cash_received", note: "Customer showed screenshot" }),
    (error) => error.status === 400 && /screenshot is not proof/.test(error.message));
    assert.equal(statements.some((sql) => sql.startsWith("UPDATE payments")), false);
    assert.equal(statements.at(-2), "ROLLBACK");
});

test("rejecting a pending payment leaves the order placed and records the reason", async (t) => {
    const statements = [];
    const client = {
        async query(sql, params = []) {
            const statement = sql.trim();
            if (statement.startsWith("INSERT INTO notifications")) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT DISTINCT u.id AS user_id")) return { rows: [] }; statements.push(statement);
            if (["BEGIN", "COMMIT"].includes(statement)) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT order_id FROM payments")) return { rows: [{ order_id: orderId }] };
            if (statement.startsWith("SELECT o.id, o.branch_id")) return { rows: [activeOrder()] };
            if (statement.startsWith("SELECT * FROM payments WHERE id")) return { rows: [{ id: paymentId, order_id: orderId,
                amount: "12.50", currency: "USD", payment_method: "aba_qr", status: "pending" }] };
            if (statement.startsWith("SELECT u.id AS user_id")) return { rows: [{ user_id: "cashier-id", is_customer: false, staff_role: "cashier" }] };
            if (statement.startsWith("UPDATE payments SET status = 'failed'")) {
                assert.deepEqual(params, [paymentId, "cashier-id", "No matching transfer in merchant app"]);
                return { rowCount: 1, rows: [{ id: paymentId, order_id: orderId, amount: "12.50", currency: "USD",
                    payment_method: "aba_qr", status: "failed", verification_note: params[2] }] };
            }
            assert.fail(`Unexpected SQL: ${statement}`);
        },
        release() { statements.push("RELEASE"); }
    };
    t.mock.method(pool, "connect", async () => client);
    const payment = await service.rejectPayment({ firebaseUid: "firebase-cashier", paymentId,
        reason: "No matching transfer in merchant app" });
    assert.equal(payment.status, "failed");
    assert.equal(statements.some((sql) => sql.startsWith("UPDATE orders")), false);
    assert.equal(statements.at(-2), "COMMIT");
});

test("reject controller derives the affected branch and emits order plus branch payment events", async (t) => {
    const statements = [];
    const client = {
        async query(sql, params = []) {
            const statement = sql.trim();
            if (statement.startsWith("INSERT INTO notifications")) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT DISTINCT u.id AS user_id")) return { rows: [] };
            statements.push(statement);
            if (["BEGIN", "COMMIT"].includes(statement)) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT order_id FROM payments")) return { rows: [{ order_id: orderId }] };
            if (statement.startsWith("SELECT o.id, o.branch_id")) return { rows: [{ ...activeOrder(), status: "placed" }] };
            if (statement.startsWith("SELECT * FROM payments WHERE id")) return { rows: [{
                id: paymentId, order_id: orderId, amount: "12.50", currency: "USD",
                payment_method: "aba_qr", status: "pending"
            }] };
            if (statement.startsWith("SELECT u.id AS user_id")) return { rows: [{
                user_id: "cashier-id", is_customer: false, staff_role: "cashier"
            }] };
            if (statement.startsWith("UPDATE payments SET status = 'failed'")) return { rowCount: 1, rows: [{
                id: paymentId, order_id: orderId, amount: "12.50", currency: "USD",
                payment_method: "aba_qr", status: "failed"
            }] };
            assert.fail(`Unexpected SQL: ${statement}`);
        },
        release() {}
    };
    t.mock.method(pool, "connect", async () => client);
    t.mock.method(pool, "query", async (sql, params) => {
        assert.match(sql, /SELECT o\.branch_id FROM payments p JOIN orders o/);
        assert.deepEqual(params, [paymentId]);
        return { rows: [{ branch_id: branchId }] };
    });

    const res = response();
    let nextError = null;
    await controller.postRejectPayment({
        params: { paymentId },
        body: { reason: "No matching transfer" },
        user: { uid: "firebase-cashier" },
        app: { get() { return null; } }
    }, res, (error) => { nextError = error; });

    assert.equal(nextError, null);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.payment.status, "failed");
});

test("full refund records its reason and marks the order refunded atomically", async (t) => {
    const statements = [];
    const client = {
        async query(sql, params = []) {
            const statement = sql.trim();
            if (statement.startsWith("INSERT INTO notifications")) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT DISTINCT u.id AS user_id")) return { rows: [] }; statements.push(statement);
            if (["BEGIN", "COMMIT"].includes(statement)) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT order_id FROM payments")) return { rows: [{ order_id: orderId }] };
            if (statement.startsWith("SELECT o.id, o.branch_id")) return { rows: [{ ...activeOrder(), status: "accepted" }] };
            if (statement.startsWith("SELECT * FROM payments WHERE id")) return { rows: [{ id: paymentId, order_id: orderId,
                amount: "12.50", currency: "USD", payment_method: "cash", status: "paid" }] };
            if (statement.startsWith("SELECT u.id AS user_id")) return { rows: [{ user_id: "manager-id", is_customer: false, staff_role: "manager" }] };
            if (statement.startsWith("SELECT id FROM payments WHERE order_id")) return { rows: [] };
            if (statement.startsWith("UPDATE payments SET status = 'refunded'")) {
                assert.deepEqual(params, [paymentId, "Order canceled by customer", "manager-id"]);
                return { rowCount: 1, rows: [{ id: paymentId, order_id: orderId, amount: "12.50", currency: "USD",
                    payment_method: "cash", status: "refunded", refund_reason: params[1], refunded_by: params[2], refunded_at: "2027-01-01T01:00:00Z" }] };
            }
            if (statement.startsWith("UPDATE orders SET status = 'refunded'")) {
                return { rowCount: 1, rows: [{ id: orderId, branch_id: branchId, status: "refunded", order_number: "ORD-1" }] };
            }
            if (statement.startsWith("INSERT INTO order_history")) {
                assert.deepEqual(params, [orderId, "manager-id", "Manual refund recorded; processed outside the backend. Reason: Order canceled by customer"]);
                return { rowCount: 1, rows: [] };
            }
            assert.fail(`Unexpected SQL: ${statement}`);
        },
        release() { statements.push("RELEASE"); }
    };
    t.mock.method(pool, "connect", async () => client);
    const result = await service.refundPayment({ firebaseUid: "firebase-manager", paymentId,
        reason: "Order canceled by customer" });
    assert.equal(result.payment.status, "refunded");
    assert.equal(result.payment.refund_reason, "Order canceled by customer");
    assert.equal(result.payment.refund_amount, "12.50");
    assert.equal(result.payment.refund_processing, "manual");
    assert.equal(result.payment.refunded_by, "manager-id");
    assert.equal(result.payment.refunded_at, "2027-01-01T01:00:00Z");
    assert.equal(result.order.status, "refunded");
    assert.equal(statements.at(-2), "COMMIT");
});

test("repeated refund of the same payment is idempotent", async (t) => {
    const statements = [];
    const client = {
        async query(sql) {
            const statement = sql.trim();
            if (statement.startsWith("INSERT INTO notifications")) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT DISTINCT u.id AS user_id")) return { rows: [] }; statements.push(statement);
            if (["BEGIN", "COMMIT"].includes(statement)) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT order_id FROM payments")) return { rows: [{ order_id: orderId }] };
            if (statement.startsWith("SELECT o.id, o.branch_id")) return { rows: [{ ...activeOrder(), status: "refunded" }] };
            if (statement.startsWith("SELECT * FROM payments WHERE id")) return { rows: [{ id: paymentId, order_id: orderId,
                amount: "12.50", currency: "USD", payment_method: "cash", status: "refunded", refund_reason: "Already returned",
                refunded_by: "manager-id", refunded_at: "2027-01-01T01:00:00Z" }] };
            if (statement.startsWith("SELECT u.id AS user_id")) return { rows: [{ user_id: "manager-id", is_customer: false, staff_role: "manager" }] };
            assert.fail(`Unexpected SQL: ${statement}`);
        },
        release() { statements.push("RELEASE"); }
    };
    t.mock.method(pool, "connect", async () => client);
    const result = await service.refundPayment({ firebaseUid: "firebase-manager", paymentId, reason: "retry" });
    assert.equal(result.already_refunded, true);
    assert.equal(result.payment.refund_processing, "manual");
    assert.equal(statements.some((sql) => sql.startsWith("UPDATE ")), false);
});

test("cashier cannot issue a refund and the transaction rolls back", async (t) => {
    const statements = [];
    const client = {
        async query(sql) {
            const statement = sql.trim();
            if (statement.startsWith("INSERT INTO notifications")) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT DISTINCT u.id AS user_id")) return { rows: [] }; statements.push(statement);
            if (["BEGIN", "ROLLBACK"].includes(statement)) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT order_id FROM payments")) return { rows: [{ order_id: orderId }] };
            if (statement.startsWith("SELECT o.id, o.branch_id")) return { rows: [{ ...activeOrder(), status: "accepted" }] };
            if (statement.startsWith("SELECT * FROM payments WHERE id")) return { rows: [{ id: paymentId, order_id: orderId,
                amount: "12.50", currency: "USD", payment_method: "cash", status: "paid" }] };
            if (statement.startsWith("SELECT u.id AS user_id")) return { rows: [{ user_id: "cashier-id", is_customer: false, staff_role: "cashier" }] };
            assert.fail(`Unexpected SQL: ${statement}`);
        },
        release() { statements.push("RELEASE"); }
    };
    t.mock.method(pool, "connect", async () => client);
    await assert.rejects(service.refundPayment({ firebaseUid: "firebase-cashier", paymentId, reason: "Not permitted" }),
        (error) => error.status === 403);
    assert.equal(statements.some((sql) => sql.startsWith("UPDATE ")), false);
    assert.equal(statements.at(-2), "ROLLBACK");
});

test("a second paid record cannot create another refund for an already-refunded order", async (t) => {
    const statements = [];
    const client = {
        async query(sql) {
            const statement = sql.trim();
            if (statement.startsWith("INSERT INTO notifications")) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT DISTINCT u.id AS user_id")) return { rows: [] }; statements.push(statement);
            if (["BEGIN", "ROLLBACK"].includes(statement)) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT order_id FROM payments")) return { rows: [{ order_id: orderId }] };
            if (statement.startsWith("SELECT o.id, o.branch_id")) return { rows: [{ ...activeOrder(), status: "accepted" }] };
            if (statement.startsWith("SELECT * FROM payments WHERE id")) return { rows: [{ id: paymentId, order_id: orderId,
                amount: "12.50", currency: "USD", payment_method: "cash", status: "paid" }] };
            if (statement.startsWith("SELECT u.id AS user_id")) return { rows: [{ user_id: "manager-id", is_customer: false, staff_role: "manager" }] };
            if (statement.startsWith("SELECT id FROM payments WHERE order_id")) return { rows: [{ id: "other-refunded-payment" }] };
            assert.fail(`Unexpected SQL: ${statement}`);
        },
        release() { statements.push("RELEASE"); }
    };
    t.mock.method(pool, "connect", async () => client);
    await assert.rejects(service.refundPayment({ firebaseUid: "firebase-manager", paymentId, reason: "Duplicate" }),
        (error) => error.status === 409 && /already has a refunded payment/.test(error.message));
    assert.equal(statements.some((sql) => sql.startsWith("UPDATE ")), false);
    assert.equal(statements.at(-2), "ROLLBACK");
});

test("refund transaction rolls back if the order state cannot be advanced", async (t) => {
    const statements = [];
    const client = {
        async query(sql) {
            const statement = sql.trim();
            if (statement.startsWith("INSERT INTO notifications")) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT DISTINCT u.id AS user_id")) return { rows: [] }; statements.push(statement);
            if (["BEGIN", "ROLLBACK"].includes(statement)) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT order_id FROM payments")) return { rows: [{ order_id: orderId }] };
            if (statement.startsWith("SELECT o.id, o.branch_id")) return { rows: [{ ...activeOrder(), status: "accepted" }] };
            if (statement.startsWith("SELECT * FROM payments WHERE id")) return { rows: [{ id: paymentId, order_id: orderId,
                amount: "12.50", currency: "USD", payment_method: "cash", status: "paid" }] };
            if (statement.startsWith("SELECT u.id AS user_id")) return { rows: [{ user_id: "manager-id", is_customer: false, staff_role: "manager" }] };
            if (statement.startsWith("SELECT id FROM payments WHERE order_id")) return { rows: [] };
            if (statement.startsWith("UPDATE payments SET status = 'refunded'")) return { rowCount: 1, rows: [{ id: paymentId, order_id: orderId,
                amount: "12.50", currency: "USD", payment_method: "cash", status: "refunded", refund_reason: "State race",
                refunded_by: "manager-id", refunded_at: "2027-01-01T01:00:00Z" }] };
            if (statement.startsWith("UPDATE orders SET status = 'refunded'")) return { rowCount: 0, rows: [] };
            assert.fail(`Unexpected SQL: ${statement}`);
        },
        release() { statements.push("RELEASE"); }
    };
    t.mock.method(pool, "connect", async () => client);
    await assert.rejects(service.refundPayment({ firebaseUid: "firebase-manager", paymentId, reason: "State race" }),
        (error) => error.status === 409 && /Order state changed/.test(error.message));
    assert.ok(statements.some((sql) => sql.startsWith("UPDATE payments SET status = 'refunded'")));
    assert.equal(statements.some((sql) => sql.startsWith("INSERT INTO order_history")), false);
    assert.equal(statements.at(-2), "ROLLBACK");
});

test("confirm endpoint requires an explicit verification method", async () => {
    const res = response();
    let forwarded = false;
    await controller.postConfirmPayment({ params: { paymentId }, body: { note: "looks paid" }, user: { uid: "cashier" } }, res, () => { forwarded = true; });
    assert.equal(res.statusCode, 400);
    assert.equal(forwarded, false);
});
