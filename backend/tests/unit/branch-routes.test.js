import test from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL = "postgresql://test:test@127.0.0.1:1/test";
process.env.FIREBASE_PROJECT_ID = "branch-route-tests";
process.env.DOTENV_CONFIG_PATH = "NUL";

const [{ default: routes }, controller, { authenticate }, { default: pool }] = await Promise.all([
    import("../../src/modules/branches/branch.routes.js"),
    import("../../src/modules/branches/branch.controller.js"),
    import("../../src/middleware/authenticate.js"),
    import("../../src/config/database.js")
]);

const restaurantId = "018f47c2-7b2a-7cc3-8a9e-123456789abc";
const branchId = "018f47c2-7b2a-7cc3-8a9e-123456789abd";
function response() {
    return { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
}

test("branch, table, and branch-menu routes require authentication", () => {
    for (const [path, method] of [
        ["/restaurants/:restaurantId/branches", "get"], ["/restaurants/:restaurantId/branches", "post"],
        ["/branches/:id", "patch"], ["/branches/:id", "delete"],
        ["/branches/:branchId/tables", "get"], ["/branches/:branchId/tables", "post"],
        ["/branches/:branchId/menu-items", "post"], ["/branches/:branchId/menu-items/:menuItemId", "patch"],
        ["/tables/:id", "patch"], ["/tables/:id", "delete"]
    ]) {
        const route = routes.stack.find((layer) => layer.route?.path === path && layer.route.methods[method]);
        assert.ok(route, `${method.toUpperCase()} ${path}`);
        assert.equal(route.route.stack[0].handle, authenticate);
    }
});

test("rejects malformed table input before acquiring a database connection", async (t) => {
    const connect = t.mock.method(pool, "connect", async () => assert.fail("unexpected connection"));
    const res = response();
    await controller.postTable({ params: { branchId }, body: { table_number: "  ", capacity: 2 } }, res, assert.fail);
    assert.equal(res.statusCode, 400);
    assert.equal(connect.mock.callCount(), 0);
});

test("branch creation validates ABA metadata and creates no malformed payload", async (t) => {
    const connect = t.mock.method(pool, "connect", async () => assert.fail("unexpected connection"));
    const res = response();
    await controller.postBranch({
        params: { restaurantId }, user: { uid: "admin" },
        body: { name: "Central", address: "1 Main Street", aba_qr_image_url: "x".repeat(2049) }
    }, res, assert.fail);
    assert.equal(res.statusCode, 400);
    assert.equal(connect.mock.callCount(), 0);
});

test("restaurant Admin branch APIs cannot set or update the platform shared ABA QR", async (t) => {
    const connect = t.mock.method(pool, "connect", async () => assert.fail("unexpected connection"));
    const createResponse = response();
    await controller.postBranch({
        params: { restaurantId }, user: { uid: "admin" },
        body: { name: "Central", address: "1 Main Street", aba_qr_image_url: "https://example.test/qr.png", aba_account_name: "Cafe" }
    }, createResponse, assert.fail);
    assert.equal(createResponse.statusCode, 400);
    assert.match(createResponse.body.message, /platform-managed/i);

    const updateResponse = response();
    await controller.patchBranch({ params: { id: branchId }, user: { uid: "admin" }, body: { aba_account_name: "Another account" } }, updateResponse, assert.fail);
    assert.equal(updateResponse.statusCode, 400);
    assert.match(updateResponse.body.message, /platform-managed/i);
    assert.equal(connect.mock.callCount(), 0);
});

test("branch menu assignment validates prices and availability before database access", async (t) => {
    const connect = t.mock.method(pool, "connect", async () => assert.fail("unexpected connection"));
    const res = response();
    await controller.postBranchMenuItem({
        params: { branchId }, user: { uid: "manager" },
        body: { menu_item_id: restaurantId, price: -1 }
    }, res, assert.fail);
    assert.equal(res.statusCode, 400);
    assert.equal(connect.mock.callCount(), 0);
});
