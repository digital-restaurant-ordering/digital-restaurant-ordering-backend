import test from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL ??= "postgresql://test:test@127.0.0.1:1/test";
process.env.DOTENV_CONFIG_PATH = "NUL";

const [{ default: pool }, { createMenuItem, listMenu, getMenuItem }, { getMenu, getMenuItemById }] = await Promise.all([
    import("../../src/config/database.js"),
    import("../../src/modules/menu/menu.service.js"),
    import("../../src/modules/menu/menu.controller.js")
]);

const restaurantId = "018f47c2-7b2a-7cc3-8a9e-123456789abc";
const requestedBranchId = "018f47c2-7b2a-7cc3-8a9e-123456789abe";
const categoryId = "018f47c2-7b2a-7cc3-8a9e-123456789abf";

test("branch menu list filters unavailable items while retaining branch pricing", async (t) => {
    let sqlSeen;
    t.mock.method(pool, "query", async (sql, params) => {
        sqlSeen = sql;
        assert.deepEqual(params, [restaurantId, requestedBranchId, null]);
        return { rows: [{ id: "available", is_available: true, price: 12, branch_id: requestedBranchId }] };
    });
    const items = await listMenu({ restaurantId, branchId: requestedBranchId });
    assert.match(sqlSeen, /bmi\.is_available = TRUE/);
    assert.equal(items.length, 1);
    assert.equal(items[0].price, 12);
});

test("branch menu detail hides unavailable or missing branch assignments; unscoped detail remains available", async (t) => {
    let call = 0;
    const query = t.mock.method(pool, "query", async (_sql, params) => {
        call += 1;
        if (call === 1) assert.deepEqual(params, [categoryId, requestedBranchId]);
        else assert.deepEqual(params, [categoryId, null]);
        return { rows: [] };
    });
    await assert.equal(await getMenuItem(categoryId, requestedBranchId), null);
    await getMenuItem(categoryId, null);
    assert.match(query.mock.calls[0].arguments[0], /bmi\.is_available = TRUE/);
    assert.match(query.mock.calls[1].arguments[0], /\$2::uuid IS NULL OR/);
});

test("customer list and detail endpoints return only branch-available rows", async (t) => {
    t.mock.method(pool, "query", async (sql) => {
        assert.match(sql, /bmi\.is_available = TRUE/);
        return { rows: [] };
    });
    const res = { body: null, statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
    await getMenu({ query: { restaurant_id: restaurantId, branch_id: requestedBranchId } }, res, assert.fail);
    assert.deepEqual(res.body.items, []);
    await getMenuItemById({ params: { id: categoryId }, query: { branch_id: requestedBranchId } }, res, assert.fail);
    assert.equal(res.statusCode, 404);
});

test("Manager cannot change a menu resource's branch assignment to an unassigned branch", async (t) => {
    const statements = [];
    const client = {
        async query(sql, params = []) {
            const statement = sql.trim();
            statements.push(statement);
            if (statement === "BEGIN" || statement === "ROLLBACK") return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT id, restaurant_id FROM categories")) {
                assert.deepEqual(params, [categoryId]);
                return { rowCount: 1, rows: [{ id: categoryId, restaurant_id: restaurantId }] };
            }
            if (statement.includes("FROM restaurant_memberships rm")) {
                assert.match(statement, /rm\.role = 'manager' AND rm\.branch_id = \$3::uuid/);
                assert.deepEqual(params, ["firebase-manager", restaurantId, requestedBranchId]);
                return { rowCount: 0, rows: [] };
            }
            assert.fail(`Unexpected SQL: ${statement}`);
        },
        release() { statements.push("RELEASE"); }
    };
    t.mock.method(pool, "connect", async () => client);

    await assert.rejects(createMenuItem({
        firebaseUid: "firebase-manager",
        categoryId,
        name: "New menu item",
        branchId: requestedBranchId,
        price: 10,
        currency: "USD"
    }), (error) => error.status === 403);

    assert.equal(statements.some((statement) => statement.startsWith("INSERT INTO menu_items")), false);
    assert.equal(statements.at(-2), "ROLLBACK");
    assert.equal(statements.at(-1), "RELEASE");
});
