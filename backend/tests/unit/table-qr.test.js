import test from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL = "postgresql://test:test@127.0.0.1:1/test";
process.env.FIREBASE_PROJECT_ID = "table-qr-tests";
process.env.DOTENV_CONFIG_PATH = "NUL";

const [{ default: pool }, controller, { default: routes }, { authenticate }] = await Promise.all([
    import("../../src/config/database.js"),
    import("../../src/modules/branches/branch.controller.js"),
    import("../../src/modules/branches/branch.routes.js"),
    import("../../src/middleware/authenticate.js")
]);

const token = "018f47c2-7b2a-7cc3-8a9e-123456789abc";
function response() {
    return { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
}

test("table QR resolver is public while table administration remains authenticated", () => {
    const resolve = routes.stack.find((layer) => layer.route?.path === "/tables/qr/:token");
    assert.ok(resolve);
    assert.equal(resolve.route.methods.get, true);
    assert.notEqual(resolve.route.stack[0].handle, authenticate);
    const edit = routes.stack.find((layer) => layer.route?.path === "/tables/:id" && layer.route.methods.patch);
    assert.equal(edit.route.stack[0].handle, authenticate);
});

test("resolves a live QR token to its restaurant, branch, table, and order context", async (t) => {
    const query = t.mock.method(pool, "query", async (sql, params) => {
        assert.match(sql, /r\.image_url/);
        assert.match(sql, /b\.status = 'active'/);
        assert.match(sql, /r\.status = 'active'/);
        assert.match(sql, /t\.status <> 'inactive'/);
        assert.deepEqual(params, [token]);
        return { rows: [{ restaurant_id: "restaurant-id", restaurant_name: "Cafe", image_url: null,
            branch_id: "branch-id", branch_name: "Central", branch_address: "1 Main St",
            table_id: "table-id", table_number: "A1", capacity: 4 }] };
    });
    const res = response();
    await controller.getTableFromQr({ params: { token } }, res, assert.fail);
    assert.deepEqual(res.body.order_context, {
        restaurant_id: "restaurant-id", branch_id: "branch-id", table_id: "table-id", order_type: "dine_in"
    });
    assert.equal(res.body.table.table_number, "A1");
    assert.deepEqual(res.body.restaurant, { id: "restaurant-id", name: "Cafe", image_url: null });
    assert.deepEqual(res.body.branch, { id: "branch-id", name: "Central", address: "1 Main St" });
    assert.equal(query.mock.callCount(), 1);
});

test("invalid table QR tokens are rejected before database access", async (t) => {
    const query = t.mock.method(pool, "query", async () => assert.fail("unexpected query"));
    const res = response();
    await controller.getTableFromQr({ params: { token: "not-a-token" } }, res, assert.fail);
    assert.equal(res.statusCode, 400);
    assert.equal(query.mock.callCount(), 0);
});

test("inactive or unknown table QR tokens return 404", async (t) => {
    t.mock.method(pool, "query", async () => ({ rows: [] }));
    const res = response();
    await controller.getTableFromQr({ params: { token } }, res, assert.fail);
    assert.equal(res.statusCode, 404);
    assert.equal(res.body.message, "Table QR code is invalid or inactive.");
});
