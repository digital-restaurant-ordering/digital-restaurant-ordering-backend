import test from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL = "postgresql://test:test@127.0.0.1:1/test";
process.env.FIREBASE_PROJECT_ID ??= "test-project";
process.env.DOTENV_CONFIG_PATH = "NUL";

const [{ default: pool }, controller, service] = await Promise.all([
    import("../../src/config/database.js"),
    import("../../src/modules/inventory/inventory.controller.js"),
    import("../../src/modules/inventory/inventory.service.js")
]);

const branchId = "018f47c2-7b2a-7cc3-8a9e-123456789abc";
const restaurantId = "018f47c2-7b2a-7cc3-8a9e-123456789abd";
const orderId = "018f47c2-7b2a-7cc3-8a9e-123456789abe";
const itemId = "018f47c2-7b2a-7cc3-8a9e-123456789abf";
const inventoryId = "018f47c2-7b2a-7cc3-8a9e-123456789ac0";
const ingredientId = "018f47c2-7b2a-7cc3-8a9e-123456789ac1";
const idempotencyKey = "018f47c2-7b2a-7cc3-8a9e-123456789ac2";

function response() {
    return {
        statusCode: 200,
        body: null,
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; }
    };
}

function mockClient(t, queryImpl) {
    const calls = [];
    const client = {
        async query(sql, params = []) {
            const statement = sql.trim();
            calls.push({ statement, params });
            if (queryImpl) return queryImpl(statement, params, calls);
            if (statement === "BEGIN" || statement === "COMMIT" || statement === "ROLLBACK") return { rowCount: 0, rows: [] };
            return { rowCount: 0, rows: [] };
        },
        release() { calls.push({ statement: "RELEASE", params: [] }); }
    };
    t.mock.method(pool, "connect", async () => client);
    return calls;
}

test("rejects invalid inventory payloads before opening a database connection", async (t) => {
    const connect = t.mock.method(pool, "connect", async () => assert.fail("unexpected DB connection"));
    const res = response();
    await controller.postBranchInventory({
        params: { branchId }, user: { uid: "manager" },
        body: { ingredient_id: ingredientId, quantity: 500 }
    }, res, assert.fail);
    assert.equal(res.statusCode, 400);
    assert.equal(connect.mock.callCount(), 0);
});

test("stock receipt requires an idempotency key and positive quantity", async (t) => {
    const connect = t.mock.method(pool, "connect", async () => assert.fail("unexpected DB connection"));
    const res = response();
    await controller.postStockMovement({
        params: { branchId, inventoryId }, user: { uid: "manager" },
        body: { transaction_type: "stock_in", quantity: "0" }
    }, res, assert.fail);
    assert.equal(res.statusCode, 400);
    assert.equal(connect.mock.callCount(), 0);
});

test("consumption batches reject duplicate order-item/inventory pairs before DB access", async (t) => {
    const connect = t.mock.method(pool, "connect", async () => assert.fail("unexpected DB connection"));
    const event = {
        order_item_id: itemId, inventory_id: inventoryId, ingredient_id: ingredientId,
        quantity_used: "0.250", event_type: "cooking_consumption"
    };
    const res = response();
    await controller.postConsumptionBatch({
        params: { branchId }, user: { uid: "cook" },
        body: { idempotency_key: idempotencyKey, events: [event, { ...event, quantity_used: "0.125" }] }
    }, res, assert.fail);
    assert.equal(res.statusCode, 400);
    assert.match(res.body.message, /only one event per order item and inventory row/);
    assert.equal(connect.mock.callCount(), 0);
});

test("consumption endpoint validates item-level cooking state before calling the DB function", async (t) => {
    const calls = mockClient(t, async (sql, params) => {
        if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rowCount: 0, rows: [] };
        if (sql.includes("FROM branches b")) {
            assert.deepEqual(params, ["firebase-cook", branchId, ["manager", "cook"]]);
            return { rowCount: 1, rows: [{ id: branchId, restaurant_id: restaurantId, user_id: "db-user", role: "cook" }] };
        }
        if (sql.includes("FROM orders o")) {
            return { rowCount: 1, rows: [{ id: orderId, status: "preparing" }] };
        }
        if (sql.startsWith("SELECT id, order_id, preparation_status")) {
            return { rowCount: 1, rows: [{ id: itemId, order_id: orderId, preparation_status: "pending" }] };
        }
        assert.fail(`unexpected SQL: ${sql}`);
    });
    const event = {
        order_item_id: itemId, inventory_id: inventoryId, ingredient_id: ingredientId,
        quantity_used: "0.250", event_type: "cooking_consumption"
    };
    await assert.rejects(
        service.recordConsumptionBatch({ firebaseUid: "firebase-cook", branchId, idempotencyKey, events: [event] }),
        (error) => error.status === 409 && /started cooking/.test(error.message)
    );
    assert.equal(calls.some((call) => call.statement.includes("record_inventory_consumption_batch")), false);
    assert.equal(calls.at(-2).statement, "ROLLBACK");
});

test("consumption batch calls the controlled SQL function only after order and item are preparing", async (t) => {
    const calls = mockClient(t, async (sql, params) => {
        if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rowCount: 0, rows: [] };
        if (sql.includes("FROM branches b")) {
            return { rowCount: 1, rows: [{ id: branchId, restaurant_id: restaurantId, user_id: "db-cook", role: "cook" }] };
        }
        if (sql.includes("FROM orders o")) {
            assert.deepEqual(params, [[itemId], branchId]);
            return { rowCount: 1, rows: [{ id: orderId, status: "preparing" }] };
        }
        if (sql.startsWith("SELECT id, order_id, preparation_status")) {
            assert.deepEqual(params, [[itemId], [orderId]]);
            return { rowCount: 1, rows: [{ id: itemId, order_id: orderId, preparation_status: "preparing" }] };
        }
        if (sql.includes("FROM inventory")) {
            assert.deepEqual(params, [[inventoryId], branchId]);
            return { rowCount: 1, rows: [{ id: inventoryId }] };
        }
        if (sql.includes("record_inventory_consumption_batch")) {
            assert.equal(params[0], idempotencyKey);
            assert.equal(params[1], branchId);
            assert.equal(params[2], "db-cook");
            assert.deepEqual(JSON.parse(params[3]), [{
                order_item_id: itemId, inventory_id: inventoryId, ingredient_id: ingredientId,
                quantity_used: "0.250", event_type: "cooking_consumption"
            }]);
            return { rowCount: 1, rows: [{ result: { batch_id: "batch-id", replayed: false, events: [] } }] };
        }
        assert.fail(`unexpected SQL: ${sql}`);
    });
    const event = {
        order_item_id: itemId, inventory_id: inventoryId, ingredient_id: ingredientId,
        quantity_used: "0.250", event_type: "cooking_consumption"
    };
    const result = await service.recordConsumptionBatch({
        firebaseUid: "firebase-cook", branchId, idempotencyKey, events: [event]
    });
    assert.deepEqual(result, { batch_id: "batch-id", replayed: false, events: [] });
    assert.equal(calls.at(-2).statement, "COMMIT");
});

test("an unscoped Manager cannot access a branch inventory", async (t) => {
    const calls = mockClient(t, async (sql) => {
        if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rowCount: 0, rows: [] };
        if (sql.includes("FROM branches b")) return { rowCount: 0, rows: [] };
        assert.fail(`unexpected SQL: ${sql}`);
    });
    await assert.rejects(
        service.listBranchInventory({ firebaseUid: "firebase-manager", branchId }),
        (error) => error.status === 403
    );
    assert.equal(calls.some((call) => call.statement.includes("FROM inventory i")), false);
    assert.equal(calls.at(-2).statement, "ROLLBACK");
});

test("starting kitchen work is blocked unless the parent order is preparing", async (t) => {
    const calls = mockClient(t, async (sql) => {
        if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rowCount: 0, rows: [] };
        if (sql.includes("FROM branches b")) {
            return { rowCount: 1, rows: [{ id: branchId, restaurant_id: restaurantId, user_id: "db-cook", role: "cook" }] };
        }
        if (sql.includes("FROM orders")) return { rowCount: 1, rows: [{ id: orderId, status: "accepted" }] };
        assert.fail(`unexpected SQL: ${sql}`);
    });
    await assert.rejects(
        service.startOrderItemCooking({ firebaseUid: "firebase-cook", branchId, orderId, orderItemId: itemId }),
        (error) => error.status === 409 && /order must be in preparing/.test(error.message)
    );
    assert.equal(calls.some((call) => call.statement.startsWith("UPDATE order_items")), false);
});
