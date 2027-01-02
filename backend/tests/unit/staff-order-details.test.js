import test from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL ??= "postgresql://test:test@127.0.0.1:1/test";
process.env.FIREBASE_PROJECT_ID ??= "test-project";
process.env.DOTENV_CONFIG_PATH = "NUL";

const [{ getBranchOrderById }, { default: pool }] = await Promise.all([
    import("../../src/modules/orders/order.controller.js"),
    import("../../src/config/database.js")
]);

const REST_A = "10000000-0000-4000-8000-000000000001";
const REST_B = "10000000-0000-4000-8000-000000000002";
const BRANCH_A1 = "20000000-0000-4000-8000-000000000001";
const BRANCH_A2 = "20000000-0000-4000-8000-000000000002";
const BRANCH_B1 = "20000000-0000-4000-8000-000000000003";
const ORDER_A1 = "e0000000-0000-4000-8000-000000000001";
const ORDER_A2 = "e0000000-0000-4000-8000-000000000002";
const ORDER_MISSING = "e0000000-0000-4000-8000-000000000099";

const USERS = new Map([
    ["uid-admin-a", { id: "u-admin-a", full_name: "Admin A" }],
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
    { user_id: "u-manager-a1", restaurant_id: REST_A, branch_id: BRANCH_A1, role: "manager", status: "active" },
    { user_id: "u-manager-null", restaurant_id: REST_A, branch_id: null, role: "manager", status: "active" },
    { user_id: "u-inactive-mgr", restaurant_id: REST_A, branch_id: BRANCH_A1, role: "manager", status: "inactive" },
    { user_id: "u-cook-a1", restaurant_id: REST_A, branch_id: BRANCH_A1, role: "cook", status: "active" },
    { user_id: "u-customer-1", restaurant_id: REST_A, branch_id: BRANCH_A1, role: "customer", status: "active" }
];

const ORDERS = [
    {
        id: ORDER_A1,
        branch_id: BRANCH_A1,
        table_id: "90000000-0000-4000-8000-000000000001",
        order_number: "GS-BKK1-0001",
        order_type: "dine_in",
        status: "preparing",
        currency: "USD",
        subtotal: "10.00",
        tax_amount: "0.00",
        service_charge: "0.00",
        discount_amount: "0.00",
        total: "10.00",
        customer_note: "Less spicy",
        created_at: "2026-12-24T01:00:00Z",
        updated_at: "2026-12-24T01:05:00Z",
        customer_id: "u-customer-1",
        customer_full_name: "Maly Sok"
    },
    {
        id: ORDER_A2,
        branch_id: BRANCH_A2,
        table_id: null,
        order_number: "GS-TK-0001",
        order_type: "pickup",
        status: "placed",
        currency: "KHR",
        subtotal: "15000.00",
        tax_amount: "0.00",
        service_charge: "0.00",
        discount_amount: "0.00",
        total: "15000.00",
        customer_note: null,
        created_at: "2026-12-24T02:00:00Z",
        updated_at: "2026-12-24T02:00:00Z",
        customer_id: "u-customer-1",
        customer_full_name: "Maly Sok"
    }
];

const ORDER_ITEMS = [
    {
        id: "oi-1",
        order_id: ORDER_A1,
        menu_item_id: "mi-1",
        kitchen_station_id: "ks-1",
        item_name: "Fish Amok",
        unit_price: "4.00",
        quantity: 2,
        line_total: "9.00",
        preparation_status: "preparing",
        special_instructions: "No cilantro",
        created_at: "2026-12-24T01:00:00Z"
    },
    {
        id: "oi-2",
        order_id: ORDER_A1,
        menu_item_id: "mi-2",
        kitchen_station_id: "ks-2",
        item_name: "Khmer Iced Coffee",
        unit_price: "1.00",
        quantity: 1,
        line_total: "1.00",
        preparation_status: "pending",
        special_instructions: null,
        created_at: "2026-12-24T01:00:01Z"
    }
];

const ORDER_ITEM_MODIFIERS = [
    { order_item_id: "oi-1", modifier_id: "mod-1", modifier_name: "Extra coconut cream", additional_price: "0.25" },
    { order_item_id: "oi-1", modifier_id: "mod-2", modifier_name: "Extra rice", additional_price: "0.25" }
];

function response() {
    return {
        statusCode: 200,
        body: null,
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; }
    };
}

function mockOrderDetailsPool(t) {
    return t.mock.method(pool, "query", async (sql, params) => {
        if (sql.includes("FROM restaurant_memberships rm")) {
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

        if (sql.includes("FROM orders o") && sql.includes("WHERE o.id = $1 AND o.branch_id = $2")) {
            const [orderId, branchId] = params;
            const order = ORDERS.find((o) => o.id === orderId && o.branch_id === branchId);
            return { rows: order ? [order] : [] };
        }

        if (sql.includes("FROM order_items")) {
            const [orderId] = params;
            return { rows: ORDER_ITEMS.filter((i) => i.order_id === orderId).map((i) => ({ ...i })) };
        }

        if (sql.includes("FROM order_item_modifiers oim")) {
            const [orderId] = params;
            const itemIds = new Set(ORDER_ITEMS.filter((i) => i.order_id === orderId).map((i) => i.id));
            return { rows: ORDER_ITEM_MODIFIERS.filter((m) => itemIds.has(m.order_item_id)) };
        }

        throw new Error(`Unexpected SQL in test: ${sql}`);
    });
}

test("restaurant-wide Admin can fetch branch order details with multiple items and modifiers", async (t) => {
    mockOrderDetailsPool(t);
    const res = response();
    await getBranchOrderById({ params: { branchId: BRANCH_A1, orderId: ORDER_A1 }, query: {}, user: { uid: "uid-admin-a" } }, res, assert.fail);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.branch.id, BRANCH_A1);
    assert.equal(res.body.order.id, ORDER_A1);
    assert.equal(res.body.order.customer_note, "Less spicy");
    assert.deepEqual(res.body.customer, { id: "u-customer-1", full_name: "Maly Sok" });
    assert.equal("email" in res.body.customer, false);
    assert.equal("delivery_address" in res.body.order, false);
    assert.equal(res.body.items.length, 2);
    assert.equal(res.body.items[0].modifiers.length, 2);
    assert.deepEqual(res.body.items[1].modifiers, []);
});

test("assigned Manager can fetch order details for assigned branch", async (t) => {
    mockOrderDetailsPool(t);
    const res = response();
    await getBranchOrderById({ params: { branchId: BRANCH_A1, orderId: ORDER_A1 }, query: {}, user: { uid: "uid-manager-a1" } }, res, assert.fail);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.order.order_number, "GS-BKK1-0001");
});

test("denies unassigned Manager, null-branch Manager, inactive Manager, Cook, Customer, and cross-restaurant Admin", async (t) => {
    mockOrderDetailsPool(t);
    const cases = [
        { uid: "uid-manager-a1", branchId: BRANCH_A2, orderId: ORDER_A2 },
        { uid: "uid-manager-null", branchId: BRANCH_A1, orderId: ORDER_A1 },
        { uid: "uid-inactive-mgr", branchId: BRANCH_A1, orderId: ORDER_A1 },
        { uid: "uid-cook-a1", branchId: BRANCH_A1, orderId: ORDER_A1 },
        { uid: "uid-customer-1", branchId: BRANCH_A1, orderId: ORDER_A1 },
        { uid: "uid-admin-a", branchId: BRANCH_B1, orderId: ORDER_A1 }
    ];
    for (const c of cases) {
        let forwarded = null;
        await getBranchOrderById({ params: { branchId: c.branchId, orderId: c.orderId }, query: {}, user: { uid: c.uid } }, response(), (err) => { forwarded = err; });
        assert.equal(forwarded?.status, 403);
    }
});

test("returns 404 when order does not exist or belongs to another branch", async (t) => {
    mockOrderDetailsPool(t);
    const res1 = response();
    await getBranchOrderById({ params: { branchId: BRANCH_A1, orderId: ORDER_MISSING }, query: {}, user: { uid: "uid-admin-a" } }, res1, assert.fail);
    assert.equal(res1.statusCode, 404);

    const res2 = response();
    await getBranchOrderById({ params: { branchId: BRANCH_A1, orderId: ORDER_A2 }, query: {}, user: { uid: "uid-admin-a" } }, res2, assert.fail);
    assert.equal(res2.statusCode, 404);
});

test("rejects malformed branchId, orderId, or restaurant_id before querying", async (t) => {
    const query = t.mock.method(pool, "query", async () => assert.fail("unexpected database query"));

    const res1 = response();
    await getBranchOrderById({ params: { branchId: "bad", orderId: ORDER_A1 }, query: {}, user: { uid: "uid-admin-a" } }, res1, assert.fail);
    assert.equal(res1.statusCode, 400);

    const res2 = response();
    await getBranchOrderById({ params: { branchId: BRANCH_A1, orderId: "bad" }, query: {}, user: { uid: "uid-admin-a" } }, res2, assert.fail);
    assert.equal(res2.statusCode, 400);

    const res3 = response();
    await getBranchOrderById({ params: { branchId: BRANCH_A1, orderId: ORDER_A1 }, query: { restaurant_id: "bad" }, user: { uid: "uid-admin-a" } }, res3, assert.fail);
    assert.equal(res3.statusCode, 400);

    assert.equal(query.mock.callCount(), 0);
});
