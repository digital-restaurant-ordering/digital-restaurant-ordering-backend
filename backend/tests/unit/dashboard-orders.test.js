import test from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL ??= "postgresql://test:test@127.0.0.1:1/test";
process.env.FIREBASE_PROJECT_ID ??= "test-project";
process.env.DOTENV_CONFIG_PATH = "NUL";

const [{ getBranchOrders, getBranchSummary }, { default: pool }] = await Promise.all([
    import("../../src/modules/orders/order.controller.js"),
    import("../../src/config/database.js")
]);

const REST_A = "10000000-0000-4000-8000-000000000001";
const REST_B = "10000000-0000-4000-8000-000000000002";
const BRANCH_A1 = "20000000-0000-4000-8000-000000000001";
const BRANCH_A2 = "20000000-0000-4000-8000-000000000002";
const BRANCH_B1 = "20000000-0000-4000-8000-000000000003";

const USERS = new Map([
    ["uid-admin-a", { id: "u-admin-a", full_name: "Admin A" }],
    ["uid-admin-a1", { id: "u-admin-a1", full_name: "Branch Admin A1" }],
    ["uid-manager-a1", { id: "u-manager-a1", full_name: "Manager A1" }],
    ["uid-manager-null", { id: "u-manager-null", full_name: "Null Manager" }],
    ["uid-inactive-mgr", { id: "u-inactive-mgr", full_name: "Inactive Manager" }],
    ["uid-cook-a1", { id: "u-cook-a1", full_name: "Cook A1" }],
    ["uid-customer-1", { id: "u-customer-1", full_name: "Maly Sok" }]
]);

const RESTAURANTS = new Map([
    [REST_A, { id: REST_A, status: "active" }],
    [REST_B, { id: REST_B, status: "active" }]
]);

const BRANCHES = new Map([
    [BRANCH_A1, { id: BRANCH_A1, restaurant_id: REST_A, name: "Boeung Keng Kang", status: "active" }],
    [BRANCH_A2, { id: BRANCH_A2, restaurant_id: REST_A, name: "Toul Kork", status: "active" }],
    [BRANCH_B1, { id: BRANCH_B1, restaurant_id: REST_B, name: "Riverside", status: "active" }]
]);

const MEMBERSHIPS = [
    { user_id: "u-admin-a", restaurant_id: REST_A, branch_id: null, role: "admin", status: "active" },
    { user_id: "u-admin-a1", restaurant_id: REST_A, branch_id: BRANCH_A1, role: "admin", status: "active" },
    { user_id: "u-manager-a1", restaurant_id: REST_A, branch_id: BRANCH_A1, role: "manager", status: "active" },
    { user_id: "u-manager-null", restaurant_id: REST_A, branch_id: null, role: "manager", status: "active" },
    { user_id: "u-inactive-mgr", restaurant_id: REST_A, branch_id: BRANCH_A1, role: "manager", status: "inactive" },
    { user_id: "u-cook-a1", restaurant_id: REST_A, branch_id: BRANCH_A1, role: "cook", status: "active" },
    { user_id: "u-customer-1", restaurant_id: REST_A, branch_id: BRANCH_A1, role: "customer", status: "active" }
];

const ORDERS = [
    { id: "o1", branch_id: BRANCH_A1, user_id: "u-customer-1", order_number: "ORD-1", order_type: "dine_in", status: "completed", currency: "USD", subtotal: "10.00", tax_amount: "0.00", service_charge: "0.00", discount_amount: "0.00", total: "10.00", table_id: "t1", created_at: "2026-12-24T01:00:00Z", updated_at: "2026-12-24T01:10:00Z" },
    { id: "o2", branch_id: BRANCH_A1, user_id: "u-customer-1", order_number: "ORD-2", order_type: "pickup", status: "placed", currency: "KHR", subtotal: "15000.00", tax_amount: "0.00", service_charge: "0.00", discount_amount: "0.00", total: "15000.00", table_id: null, created_at: "2026-12-24T02:00:00Z", updated_at: "2026-12-24T02:00:00Z" },
    { id: "o3", branch_id: BRANCH_A1, user_id: "u-customer-1", order_number: "ORD-3", order_type: "delivery", status: "canceled", currency: "USD", subtotal: "8.00", tax_amount: "0.00", service_charge: "0.00", discount_amount: "0.00", total: "8.00", table_id: null, created_at: "2026-12-24T03:00:00Z", updated_at: "2026-12-24T03:05:00Z" },
    { id: "o4", branch_id: BRANCH_B1, user_id: "u-customer-1", order_number: "ORD-B1", order_type: "pickup", status: "completed", currency: "USD", subtotal: "99.00", tax_amount: "0.00", service_charge: "0.00", discount_amount: "0.00", total: "99.00", table_id: null, created_at: "2026-12-24T04:00:00Z", updated_at: "2026-12-24T04:05:00Z" }
];

const PAYMENTS = [
    { id: "p1", order_id: "o1", amount: 6.00, currency: "USD", status: "paid" },
    { id: "p1b", order_id: "o1", amount: 4.00, currency: "USD", status: "paid" },
    { id: "p2", order_id: "o2", amount: 15000.00, currency: "KHR", status: "pending" },
    { id: "p3", order_id: "o3", amount: 8.00, currency: "USD", status: "refunded" },
    { id: "p3b", order_id: "o3", amount: 4.00, currency: "USD", status: "partially_refunded" },
    { id: "p4", order_id: "o1", amount: 5.00, currency: "USD", status: "failed" },
    { id: "p5", order_id: "o4", amount: 99.00, currency: "USD", status: "paid" }
];

function response() {
    return {
        statusCode: 200,
        body: null,
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; }
    };
}

function mockDashboardPool(t) {
    return t.mock.method(pool, "query", async (sql, params) => {
        if (sql.includes("FROM restaurant_memberships rm")) {
            assert.match(sql, /rm\.role = 'admin' AND \(rm\.branch_id IS NULL OR rm\.branch_id = b\.id\)/);
            assert.match(sql, /rm\.role = 'manager' AND rm\.branch_id = b\.id/);
            const [firebaseUid, branchId, restaurantId] = params;
            const user = USERS.get(firebaseUid);
            const branch = BRANCHES.get(branchId);
            const restaurant = branch ? RESTAURANTS.get(branch.restaurant_id) : null;
            if (!user || !branch || branch.status !== "active" || !restaurant || restaurant.status !== "active") {
                return { rowCount: 0, rows: [] };
            }
            if (restaurantId && branch.restaurant_id !== restaurantId) {
                return { rowCount: 0, rows: [] };
            }
            const allowed = MEMBERSHIPS.some((rm) =>
                rm.user_id === user.id
                && rm.restaurant_id === branch.restaurant_id
                && rm.status === "active"
                && ((rm.role === "admin" && (rm.branch_id === null || rm.branch_id === branch.id)) || (rm.role === "manager" && rm.branch_id === branch.id))
            );
            return allowed
                ? { rowCount: 1, rows: [{ id: branch.id, restaurant_id: branch.restaurant_id, name: branch.name }] }
                : { rowCount: 0, rows: [] };
        }

        if (sql.includes("SELECT o.id, o.branch_id, o.table_id")) {
            const [branchId, status, limit, offset] = params;
            const filtered = ORDERS
                .filter((o) => o.branch_id === branchId && (!status || o.status === status))
                .sort((a, b) => b.created_at.localeCompare(a.created_at))
                .slice(offset, offset + limit)
                .map((o) => ({
                    id: o.id,
                    branch_id: o.branch_id,
                    table_id: o.table_id,
                    order_number: o.order_number,
                    order_type: o.order_type,
                    status: o.status,
                    currency: o.currency,
                    subtotal: o.subtotal,
                    tax_amount: o.tax_amount,
                    service_charge: o.service_charge,
                    discount_amount: o.discount_amount,
                    total: o.total,
                    customer_name: "Maly Sok",
                    created_at: o.created_at,
                    updated_at: o.updated_at
                }));
            return { rows: filtered };
        }

        if (sql.includes("SELECT COUNT(*)::int AS total")) {
            const [branchId, status] = params;
            const total = ORDERS.filter((o) => o.branch_id === branchId && (!status || o.status === status)).length;
            return { rows: [{ total }] };
        }

        if (sql.includes("GROUP BY o.status")) {
            const [branchId] = params;
            const counts = new Map();
            for (const o of ORDERS.filter((x) => x.branch_id === branchId)) {
                counts.set(o.status, (counts.get(o.status) ?? 0) + 1);
            }
            return {
                rows: [...counts.entries()]
                    .sort(([a], [b]) => a.localeCompare(b))
                    .map(([status, count]) => ({ status, count }))
            };
        }

        if (sql.includes("FROM payments p")) {
            assert.match(sql, /p\.status = 'paid'/);
            const [branchId] = params;
            const branchOrderIds = new Set(ORDERS.filter((o) => o.branch_id === branchId).map((o) => o.id));
            const byCurrency = new Map();
            for (const p of PAYMENTS) {
                if (!branchOrderIds.has(p.order_id) || p.status !== "paid") continue;
                const entry = byCurrency.get(p.currency) ?? { paid_payment_count: 0, gross_paid_revenue: 0 };
                entry.paid_payment_count += 1;
                entry.gross_paid_revenue += p.amount;
                byCurrency.set(p.currency, entry);
            }
            return {
                rows: [...byCurrency.entries()]
                    .sort(([a], [b]) => a.localeCompare(b))
                    .map(([currency, v]) => ({
                        currency,
                        paid_payment_count: v.paid_payment_count,
                        gross_paid_revenue: v.gross_paid_revenue.toFixed(2)
                    }))
            };
        }

        if (sql.includes("LIMIT 5")) {
            const [branchId] = params;
            return {
                rows: ORDERS
                    .filter((o) => o.branch_id === branchId)
                    .sort((a, b) => b.created_at.localeCompare(a.created_at))
                    .slice(0, 5)
                    .map((o) => ({
                        id: o.id,
                        branch_id: o.branch_id,
                        order_number: o.order_number,
                        order_type: o.order_type,
                        status: o.status,
                        currency: o.currency,
                        total: o.total,
                        customer_name: "Maly Sok",
                        created_at: o.created_at
                    }))
            };
        }

        throw new Error(`Unexpected SQL in test: ${sql}`);
    });
}

test("restaurant-wide Admin can list branch orders and view dashboard summary", async (t) => {
    mockDashboardPool(t);
    const listRes = response();
    await getBranchOrders({ params: { branchId: BRANCH_A1 }, query: {}, user: { uid: "uid-admin-a" } }, listRes, assert.fail);
    assert.equal(listRes.statusCode, 200);
    assert.equal(listRes.body.branch.id, BRANCH_A1);
    assert.equal(listRes.body.orders.length, 3);
    assert.equal(listRes.body.pagination.total, 3);
    assert.equal("delivery_address" in listRes.body.orders[0], false);

    const summaryRes = response();
    await getBranchSummary({ params: { branchId: BRANCH_A1 }, query: {}, user: { uid: "uid-admin-a" } }, summaryRes, assert.fail);
    assert.equal(summaryRes.statusCode, 200);
    assert.deepEqual(summaryRes.body.summary.period, { scope: "all_time", from: null, to: null });
    assert.equal(summaryRes.body.summary.total_orders, 3);
    assert.deepEqual(summaryRes.body.summary.orders_by_status, [
        { status: "canceled", count: 1 },
        { status: "completed", count: 1 },
        { status: "placed", count: 1 }
    ]);
    assert.deepEqual(summaryRes.body.summary.sales_by_currency, [
        { currency: "USD", paid_payment_count: 2, gross_paid_revenue: "10.00" }
    ]);
    assert.equal(summaryRes.body.summary.recent_orders.length, 3);
});

test("assigned Manager can list branch orders and view summary", async (t) => {
    mockDashboardPool(t);
    const listRes = response();
    await getBranchOrders({ params: { branchId: BRANCH_A1 }, query: { limit: "2", offset: "0" }, user: { uid: "uid-manager-a1" } }, listRes, assert.fail);
    assert.equal(listRes.statusCode, 200);
    assert.equal(listRes.body.orders.length, 2);
    assert.equal(listRes.body.pagination.total, 3);

    const summaryRes = response();
    await getBranchSummary({ params: { branchId: BRANCH_A1 }, query: {}, user: { uid: "uid-manager-a1" } }, summaryRes, assert.fail);
    assert.equal(summaryRes.statusCode, 200);
    assert.equal(summaryRes.body.summary.total_orders, 3);
});

test("branch-scoped Admin can list only the assigned branch's orders and summary", async (t) => {
    mockDashboardPool(t);
    const listRes = response();
    await getBranchOrders({
        params: { branchId: BRANCH_A1 }, query: {}, user: { uid: "uid-admin-a1" }
    }, listRes, assert.fail);
    assert.equal(listRes.statusCode, 200);
    assert.ok(listRes.body.orders.length > 0);

    const summaryRes = response();
    await getBranchSummary({
        params: { branchId: BRANCH_A1 }, query: {}, user: { uid: "uid-admin-a1" }
    }, summaryRes, assert.fail);
    assert.equal(summaryRes.statusCode, 200);

    const deniedRes = response();
    let deniedError;
    await getBranchOrders({
        params: { branchId: BRANCH_A2 }, query: {}, user: { uid: "uid-admin-a1" }
    }, deniedRes, (error) => { deniedError = error; });
    assert.equal(deniedError?.status, 403);
});

test("unassigned Manager, null-branch Manager, inactive Manager, Cook, and Customer are denied", async (t) => {
    mockDashboardPool(t);
    const cases = [
        { uid: "uid-manager-a1", branchId: BRANCH_A2 },
        { uid: "uid-manager-null", branchId: BRANCH_A1 },
        { uid: "uid-inactive-mgr", branchId: BRANCH_A1 },
        { uid: "uid-cook-a1", branchId: BRANCH_A1 },
        { uid: "uid-customer-1", branchId: BRANCH_A1 }
    ];

    for (const c of cases) {
        let listErr = null;
        await getBranchOrders({ params: { branchId: c.branchId }, query: {}, user: { uid: c.uid } }, response(), (err) => { listErr = err; });
        assert.equal(listErr?.status, 403);

        let summaryErr = null;
        await getBranchSummary({ params: { branchId: c.branchId }, query: {}, user: { uid: c.uid } }, response(), (err) => { summaryErr = err; });
        assert.equal(summaryErr?.status, 403);
    }
});

test("cross-restaurant Admin and mismatched restaurant_id query are denied", async (t) => {
    mockDashboardPool(t);
    let err1 = null;
    await getBranchOrders({ params: { branchId: BRANCH_B1 }, query: {}, user: { uid: "uid-admin-a" } }, response(), (err) => { err1 = err; });
    assert.equal(err1?.status, 403);

    let err2 = null;
    await getBranchSummary({ params: { branchId: BRANCH_A1 }, query: { restaurant_id: REST_B }, user: { uid: "uid-admin-a" } }, response(), (err) => { err2 = err; });
    assert.equal(err2?.status, 403);
});

test("rejects invalid branch UUID, restaurant_id, status, and pagination before querying", async (t) => {
    const query = t.mock.method(pool, "query", async () => assert.fail("unexpected database query"));

    const res1 = response();
    await getBranchOrders({ params: { branchId: "not-a-uuid" }, query: {}, user: { uid: "uid-admin-a" } }, res1, assert.fail);
    assert.equal(res1.statusCode, 400);

    const res2 = response();
    await getBranchSummary({ params: { branchId: "not-a-uuid" }, query: {}, user: { uid: "uid-admin-a" } }, res2, assert.fail);
    assert.equal(res2.statusCode, 400);

    const res3 = response();
    await getBranchOrders({ params: { branchId: BRANCH_A1 }, query: { limit: "101" }, user: { uid: "uid-admin-a" } }, res3, assert.fail);
    assert.equal(res3.statusCode, 400);

    const res4 = response();
    await getBranchOrders({ params: { branchId: BRANCH_A1 }, query: { offset: "-1" }, user: { uid: "uid-admin-a" } }, res4, assert.fail);
    assert.equal(res4.statusCode, 400);

    const res5 = response();
    await getBranchOrders({ params: { branchId: BRANCH_A1 }, query: { status: "unknown" }, user: { uid: "uid-admin-a" } }, res5, assert.fail);
    assert.equal(res5.statusCode, 400);

    assert.equal(query.mock.callCount(), 0);
});

test("returns empty branch results and zeroed summary when branch has no orders", async (t) => {
    mockDashboardPool(t);
    const listRes = response();
    await getBranchOrders({ params: { branchId: BRANCH_A2 }, query: {}, user: { uid: "uid-admin-a" } }, listRes, assert.fail);
    assert.equal(listRes.statusCode, 200);
    assert.deepEqual(listRes.body.orders, []);
    assert.equal(listRes.body.pagination.total, 0);

    const summaryRes = response();
    await getBranchSummary({ params: { branchId: BRANCH_A2 }, query: {}, user: { uid: "uid-admin-a" } }, summaryRes, assert.fail);
    assert.equal(summaryRes.statusCode, 200);
    assert.deepEqual(summaryRes.body.summary, {
        period: { scope: "all_time", from: null, to: null },
        total_orders: 0,
        orders_by_status: [],
        sales_by_currency: [],
        recent_orders: []
    });
});
