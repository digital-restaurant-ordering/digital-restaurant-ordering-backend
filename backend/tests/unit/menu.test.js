import test from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL ??= "postgresql://test:test@127.0.0.1:1/test";
process.env.DOTENV_CONFIG_PATH = "NUL";

const [{ default: pool }, { createMenuItem }] = await Promise.all([
    import("../../src/config/database.js"),
    import("../../src/modules/menu/menu.service.js")
]);

const restaurantId = "018f47c2-7b2a-7cc3-8a9e-123456789abc";
const requestedBranchId = "018f47c2-7b2a-7cc3-8a9e-123456789abe";
const categoryId = "018f47c2-7b2a-7cc3-8a9e-123456789abf";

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
