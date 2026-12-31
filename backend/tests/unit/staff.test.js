import test from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL = "postgresql://test:test@127.0.0.1:1/test";
process.env.FIREBASE_PROJECT_ID = "staff-module-tests";
process.env.DOTENV_CONFIG_PATH = "NUL";

const [{ default: pool }, controller, service, { default: routes }, { authenticate }] = await Promise.all([
    import("../../src/config/database.js"),
    import("../../src/modules/staff/staff.controller.js"),
    import("../../src/modules/staff/staff.service.js"),
    import("../../src/modules/staff/staff.routes.js"),
    import("../../src/middleware/authenticate.js")
]);

const restaurantId = "018f47c2-7b2a-7cc3-8a9e-123456789abc";
const membershipId = "018f47c2-7b2a-7cc3-8a9e-123456789abd";
const branchId = "018f47c2-7b2a-7cc3-8a9e-123456789abe";
function response() {
    return { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
}

test("staff management routes require authentication", () => {
    for (const method of ["get", "post", "patch", "delete"]) {
        const route = routes.stack.find((layer) => layer.route?.methods[method]);
        assert.ok(route);
        assert.equal(route.route.stack[0].handle, authenticate);
    }
});

test("staff creation validates role and branch scope before database access", async (t) => {
    const connect = t.mock.method(pool, "connect", async () => assert.fail("unexpected connection"));
    const res = response();
    await controller.postStaff({
        params: { restaurantId }, user: { uid: "admin" },
        body: { email: "cook@example.test", role: "cook" }
    }, res, assert.fail);
    assert.equal(res.statusCode, 400);
    assert.equal(connect.mock.callCount(), 0);
});

test("staff management accepts Admin, Manager, cashier, server, cook, and driver roles", () => {
    for (const role of ["admin", "manager", "cashier", "server", "cook", "driver"]) assert.equal(service.STAFF_ROLES.has(role), true);
    assert.equal(service.STAFF_ROLES.has("customer"), false);
});

test("deactivating the final active Admin rolls back the membership change", async (t) => {
    const statements = [];
    const client = {
        async query(sql) {
            const statement = sql.trim();
            statements.push(statement);
            if (statement === "BEGIN" || statement === "ROLLBACK") return { rowCount: 0, rows: [] };
            if (statement.includes("FROM restaurants r") && statement.includes("JOIN restaurant_memberships rm")) return { rows: [{ id: restaurantId }] };
            if (statement.startsWith("SELECT id, user_id, role, branch_id, status")) {
                return { rows: [{ id: membershipId, user_id: "admin-user", role: "admin", branch_id: null, status: "active" }] };
            }
            if (statement.startsWith("UPDATE restaurant_memberships SET")) return { rowCount: 1, rows: [] };
            if (statement.startsWith("SELECT COUNT(*)::int")) return { rows: [{ count: 0 }] };
            assert.fail(`Unexpected SQL: ${statement}`);
        },
        release() { statements.push("RELEASE"); }
    };
    t.mock.method(pool, "connect", async () => client);
    await assert.rejects(
        service.deactivateStaffMembership({ firebaseUid: "firebase-admin", restaurantId, membershipId }),
        (error) => error.status === 409 && /at least one active Admin/.test(error.message)
    );
    assert.equal(statements.at(-2), "ROLLBACK");
    assert.equal(statements.at(-1), "RELEASE");
});

test("staff changes validate branch scope before updating a membership", async (t) => {
    const statements = [];
    const client = {
        async query(sql) {
            const statement = sql.trim();
            statements.push(statement);
            if (statement === "BEGIN" || statement === "ROLLBACK") return { rowCount: 0, rows: [] };
            if (statement.includes("FROM restaurants r") && statement.includes("JOIN restaurant_memberships rm")) return { rows: [{ id: restaurantId }] };
            if (statement.startsWith("SELECT id, user_id, role, branch_id, status")) {
                return { rows: [{ id: membershipId, user_id: "cook-user", role: "cook", branch_id: branchId, status: "active" }] };
            }
            assert.fail(`Unexpected SQL: ${statement}`);
        },
        release() { statements.push("RELEASE"); }
    };
    t.mock.method(pool, "connect", async () => client);
    await assert.rejects(
        service.updateStaffMembership({ firebaseUid: "firebase-admin", restaurantId, membershipId, changes: { role: "admin" } }),
        (error) => error.status === 400 && /Admin memberships must be restaurant-wide/.test(error.message)
    );
    assert.equal(statements.at(-2), "ROLLBACK");
    assert.equal(statements.some((sql) => sql.startsWith("UPDATE restaurant_memberships SET")), false);
});
