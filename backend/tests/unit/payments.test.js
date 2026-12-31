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
        for (const route of routesWithMethod) assert.equal(route.route.stack[0].handle, authenticate);
    }
});

test("repeated payment recording returns the existing pending record without inserting a duplicate", async (t) => {
    const statements = [];
    const pending = { id: paymentId, order_id: orderId, amount: "12.50", currency: "USD",
        payment_method: "cash", status: "pending", created_at: "2026-12-30T00:00:00Z" };
    const client = {
        async query(sql) {
            const statement = sql.trim(); statements.push(statement);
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
            const statement = sql.trim(); statements.push(statement);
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
            const statement = sql.trim(); statements.push(statement);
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
            const statement = sql.trim(); statements.push(statement);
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

test("full refund records its reason and marks the order refunded atomically", async (t) => {
    const statements = [];
    const client = {
        async query(sql, params = []) {
            const statement = sql.trim(); statements.push(statement);
            if (["BEGIN", "COMMIT"].includes(statement)) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT order_id FROM payments")) return { rows: [{ order_id: orderId }] };
            if (statement.startsWith("SELECT o.id, o.branch_id")) return { rows: [activeOrder()] };
            if (statement.startsWith("SELECT * FROM payments WHERE id")) return { rows: [{ id: paymentId, order_id: orderId,
                amount: "12.50", currency: "USD", payment_method: "cash", status: "paid" }] };
            if (statement.startsWith("SELECT u.id AS user_id")) return { rows: [{ user_id: "manager-id", is_customer: false, staff_role: "manager" }] };
            if (statement.startsWith("UPDATE payments SET status = 'refunded'")) {
                assert.deepEqual(params, [paymentId, "Order canceled by customer", "manager-id"]);
                return { rowCount: 1, rows: [{ id: paymentId, order_id: orderId, amount: "12.50", currency: "USD",
                    payment_method: "cash", status: "refunded", refund_reason: params[1], refunded_by: params[2] }] };
            }
            if (statement.startsWith("UPDATE orders SET status = 'refunded'")) {
                return { rowCount: 1, rows: [{ id: orderId, branch_id: branchId, status: "refunded", order_number: "ORD-1" }] };
            }
            if (statement.startsWith("INSERT INTO order_history")) {
                assert.deepEqual(params, [orderId, "manager-id", "Order canceled by customer"]);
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
    assert.equal(result.order.status, "refunded");
    assert.equal(statements.at(-2), "COMMIT");
});

test("confirm endpoint requires an explicit verification method", async () => {
    const res = response();
    let forwarded = false;
    await controller.postConfirmPayment({ params: { paymentId }, body: { note: "looks paid" }, user: { uid: "cashier" } }, res, () => { forwarded = true; });
    assert.equal(res.statusCode, 400);
    assert.equal(forwarded, false);
});
