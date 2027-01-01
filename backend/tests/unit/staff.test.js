import test from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL = "postgresql://test:test@127.0.0.1:1/test";
process.env.FIREBASE_PROJECT_ID = "staff-module-tests";
process.env.DOTENV_CONFIG_PATH = "NUL";

const [{ default: pool }, controller, service, { default: routes }, { authenticate }, { auth }] = await Promise.all([
    import("../../src/config/database.js"),
    import("../../src/modules/staff/staff.controller.js"),
    import("../../src/modules/staff/staff.service.js"),
    import("../../src/modules/staff/staff.routes.js"),
    import("../../src/middleware/authenticate.js"),
    import("../../src/config/firebase-admin.js")
]);

const restaurantId = "018f47c2-7b2a-7cc3-8a9e-123456789abc";
const membershipId = "018f47c2-7b2a-7cc3-8a9e-123456789abd";
const branchId = "018f47c2-7b2a-7cc3-8a9e-123456789abe";
function response() {
    return { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
}

const targetStaffUser = {
    id: "staff-user-id",
    firebase_uid: "firebase-staff-uid",
    email: "cook@example.test",
    full_name: "Restaurant Cook"
};

function mockStaffCreation(t, getFirebaseUser) {
    const statements = [];
    const client = {
        async query(sql) {
            const statement = sql.trim();
            statements.push(statement);
            if (["BEGIN", "COMMIT", "ROLLBACK"].includes(statement)) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT r.id")) return { rows: [{ id: restaurantId }] };
            if (statement.startsWith("SELECT 1 FROM branches")) return { rowCount: 1, rows: [{ ok: 1 }] };
            if (statement.startsWith("SELECT id, firebase_uid, email, full_name")) {
                return { rows: [targetStaffUser] };
            }
            if (statement.startsWith("SELECT id FROM restaurant_memberships")) return { rows: [] };
            if (statement.startsWith("INSERT INTO restaurant_memberships")) {
                return { rows: [{ membership_id: membershipId, restaurant_id: restaurantId,
                    branch_id: branchId, role: "cook", status: "active", created_at: "now" }] };
            }
            if (statement.startsWith("SELECT COUNT(*)::int")) return { rows: [{ count: 1 }] };
            assert.fail(`Unexpected SQL: ${statement}`);
        },
        release() { statements.push("RELEASE"); }
    };
    t.mock.method(pool, "connect", async () => client);
    t.mock.method(auth, "getUser", getFirebaseUser);
    const result = service.createStaffMembership({
        firebaseUid: "firebase-admin",
        restaurantId,
        email: targetStaffUser.email,
        role: "cook",
        branchId
    });
    return { result, statements };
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

test("staff membership requires a matching verified Firebase identity", async (t) => {
    const { result, statements } = mockStaffCreation(t, async (uid) => {
        assert.equal(uid, targetStaffUser.firebase_uid);
        return { uid, email: "COOK@example.test", emailVerified: true, disabled: false };
    });
    const staff = await result;
    assert.equal(staff.user_id, targetStaffUser.id);
    assert.equal(staff.status, "active");
    assert.equal(statements.at(-2), "COMMIT");
});

test("staff membership rejects an unverified Firebase identity", async (t) => {
    const { result, statements } = mockStaffCreation(t, async (uid) => ({
        uid, email: targetStaffUser.email, emailVerified: false, disabled: false
    }));
    await assert.rejects(result, (error) => error.status === 403);
    assert.equal(statements.some((sql) => sql.startsWith("INSERT INTO restaurant_memberships")), false);
    assert.equal(statements.at(-2), "ROLLBACK");
});

test("staff membership rejects a verified Firebase identity with a different email", async (t) => {
    const { result, statements } = mockStaffCreation(t, async (uid) => ({
        uid, email: "different@example.test", emailVerified: true, disabled: false
    }));
    await assert.rejects(result, (error) => error.status === 403);
    assert.equal(statements.some((sql) => sql.startsWith("INSERT INTO restaurant_memberships")), false);
    assert.equal(statements.at(-2), "ROLLBACK");
});

test("staff membership rejects accounts with no Firebase identity", async (t) => {
    const { result, statements } = mockStaffCreation(t, async () => {
        throw Object.assign(new Error("User not found"), { code: "auth/user-not-found" });
    });
    await assert.rejects(result, (error) => error.status === 403);
    assert.equal(statements.some((sql) => sql.startsWith("INSERT INTO restaurant_memberships")), false);
    assert.equal(statements.at(-2), "ROLLBACK");
});

test("deactivating staff disconnects their realtime sessions without exposing the Firebase UID", async (t) => {
    const statements = [];
    const client = {
        async query(sql) {
            const statement = sql.trim();
            statements.push(statement);
            if (["BEGIN", "COMMIT", "ROLLBACK"].includes(statement)) return { rowCount: 0, rows: [] };
            if (statement.includes("FROM restaurants r") && statement.includes("JOIN restaurant_memberships rm")) return { rows: [{ id: restaurantId }] };
            if (statement.startsWith("SELECT id, user_id, role, branch_id, status")) {
                return { rows: [{ id: membershipId, user_id: "staff-user-id", role: "cook", branch_id: branchId, status: "active" }] };
            }
            if (statement.startsWith("SELECT 1 FROM branches")) return { rowCount: 1, rows: [{ ok: 1 }] };
            if (statement.startsWith("UPDATE restaurant_memberships SET")) return { rowCount: 1, rows: [] };
            if (statement.startsWith("SELECT COUNT(*)::int")) return { rows: [{ count: 1 }] };
            if (statement.startsWith("SELECT rm.id AS membership_id")) {
                return { rows: [{ membership_id: membershipId, restaurant_id: restaurantId,
                    branch_id: branchId, role: "cook", status: "inactive",
                    user_id: "staff-user-id", firebase_uid: "firebase-staff-uid", email: "cook@example.test" }] };
            }
            assert.fail(`Unexpected SQL: ${statement}`);
        },
        release() { statements.push("RELEASE"); }
    };
    const disconnected = [];
    const io = {
        of(namespace) {
            assert.equal(namespace, "/");
            return {
                fetchSockets: async () => [{
                    data: { user: { uid: "firebase-staff-uid" } },
                    disconnect(close) { disconnected.push(close); },
                }],
            };
        },
    };
    t.mock.method(pool, "connect", async () => client);
    const res = response();
    await controller.deleteStaff({
        params: { restaurantId, membershipId },
        user: { uid: "firebase-admin" },
        app: { get: (name) => name === "io" ? io : undefined },
    }, res, assert.fail);

    assert.equal(res.body.success, true);
    assert.equal(res.body.staff.status, "inactive");
    assert.equal("firebase_uid" in res.body.staff, false);
    assert.deepEqual(disconnected, [true]);
    assert.equal(statements.at(-2), "COMMIT");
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

test("Admin memberships can be scoped to an assigned active branch", async (t) => {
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
            if (statement.startsWith("SELECT firebase_uid, email FROM users")) {
                return { rows: [{ firebase_uid: "firebase-cook-user", email: "cook@example.test" }] };
            }
            if (statement.startsWith("SELECT 1 FROM branches")) return { rowCount: 1, rows: [{ ok: 1 }] };
            if (statement.startsWith("UPDATE restaurant_memberships SET")) return { rowCount: 1, rows: [] };
            if (statement.startsWith("SELECT COUNT(*)::int")) return { rows: [{ count: 1 }] };
            if (statement.startsWith("SELECT rm.id AS membership_id")) {
                return { rows: [{ membership_id: membershipId, role: "admin", branch_id: branchId, status: "active" }] };
            }
            if (statement === "COMMIT") return { rowCount: 0, rows: [] };
            assert.fail(`Unexpected SQL: ${statement}`);
        },
        release() { statements.push("RELEASE"); }
    };
    t.mock.method(pool, "connect", async () => client);
    t.mock.method(auth, "getUser", async (uid) => {
        assert.equal(uid, "firebase-cook-user");
        return { uid, email: "cook@example.test", emailVerified: true, disabled: false };
    });
    const result = await service.updateStaffMembership({
        firebaseUid: "firebase-admin", restaurantId, membershipId, changes: { role: "admin" }
    });
    assert.equal(result.role, "admin");
    assert.equal(result.branch_id, branchId);
    assert.equal(statements.includes("COMMIT"), true);
    assert.equal(statements.some((sql) => sql.startsWith("UPDATE restaurant_memberships SET")), true);
});
