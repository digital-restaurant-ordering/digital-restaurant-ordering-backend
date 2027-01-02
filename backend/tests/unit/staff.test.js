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
const otherRestaurantId = "018f47c2-7b2a-7cc3-8a9e-123456789abf";
const membershipId = "018f47c2-7b2a-7cc3-8a9e-123456789abd";
const branchId = "018f47c2-7b2a-7cc3-8a9e-123456789abe";
const secondBranchId = "018f47c2-7b2a-7cc3-8a9e-123456789ac0";
const unassignedBranchId = "018f47c2-7b2a-7cc3-8a9e-123456789ac1";
function response() {
    return { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
}

function assertStaffAccessSql(sql) {
    assert.match(sql, /rm\.status = 'active'/);
    assert.match(sql, /r\.status = 'active'/);
    assert.match(sql, /b\.status = 'active'/);
    assert.match(sql, /rm\.role = 'admin' AND rm\.branch_id IS NULL/);
    assert.match(sql, /rm\.role = 'manager' AND rm\.branch_id = b\.id/);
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
            if (statement.startsWith("INSERT INTO notifications")) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT DISTINCT u.id AS user_id")) return { rows: [] };
            statements.push(statement);
            if (["BEGIN", "COMMIT", "ROLLBACK"].includes(statement)) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT r.id")) {
                return { rows: [{ id: restaurantId, role: "admin", branch_id: null }] };
            }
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

test("assigned Manager can create a cashier when no restaurant-wide Admin exists", async (t) => {
    const statements = [];
    const client = {
        async query(sql) {
            const statement = sql.trim();
            if (statement.startsWith("INSERT INTO notifications")) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT DISTINCT u.id AS user_id")) return { rows: [] };
            statements.push(statement);
            if (["BEGIN", "COMMIT", "ROLLBACK"].includes(statement)) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT r.id")) {
                assertStaffAccessSql(statement);
                return { rows: [{ id: restaurantId, role: "manager", branch_id: branchId }] };
            }
            if (statement.startsWith("SELECT 1 FROM branches")) return { rowCount: 1, rows: [{ ok: 1 }] };
            if (statement.startsWith("SELECT id, firebase_uid, email, full_name")) return { rows: [targetStaffUser] };
            if (statement.startsWith("SELECT id FROM restaurant_memberships")) return { rows: [] };
            if (statement.startsWith("INSERT INTO restaurant_memberships")) {
                assert.deepEqual(sql.includes("role"), true);
                return { rows: [{ membership_id: membershipId, restaurant_id: restaurantId,
                    branch_id: branchId, role: "cashier", status: "active", created_at: "now" }] };
            }
            if (statement.startsWith("SELECT COUNT(*)::int")) assert.fail("Cashier creation must not run the last-Admin guard");
            assert.fail(`Unexpected SQL: ${statement}`);
        },
        release() { statements.push("RELEASE"); }
    };
    t.mock.method(pool, "connect", async () => client);
    t.mock.method(auth, "getUser", async (uid) => ({ uid, email: targetStaffUser.email, emailVerified: true, disabled: false }));
    const staff = await service.createStaffMembership({
        firebaseUid: "firebase-manager", restaurantId, email: targetStaffUser.email,
        role: "cashier", branchId
    });
    assert.equal(staff.role, "cashier");
    assert.equal(staff.branch_id, branchId);
    assert.equal(statements.filter((sql) => sql.startsWith("INSERT INTO restaurant_memberships")).length, 1);
    assert.equal(statements.some((sql) => sql.startsWith("UPDATE restaurant_memberships SET")), false);
    assert.equal(statements.some((sql) => sql.startsWith("DELETE FROM restaurant_memberships")), false);
    assert.equal(statements.at(-2), "COMMIT");
});

test("restaurant-wide Admin lists all staff memberships for the restaurant", async (t) => {
    const client = {
        async query(sql, params) {
            const statement = sql.trim();
            if (statement.startsWith("INSERT INTO notifications")) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT DISTINCT u.id AS user_id")) return { rows: [] };
            if (statement.startsWith("SELECT r.id")) {
                assertStaffAccessSql(statement);
                assert.deepEqual(params, ["firebase-admin", restaurantId]);
                return { rows: [{ id: restaurantId, role: "admin", branch_id: null }] };
            }
            assert.match(statement, /WHERE rm\.restaurant_id = \$1 AND rm\.role <> 'customer'/);
            assert.doesNotMatch(statement, /rm\.branch_id = ANY/);
            assert.deepEqual(params, [restaurantId]);
            return { rows: [
                { membership_id: "all-branch-a", branch_id: branchId },
                { membership_id: "all-branch-b", branch_id: secondBranchId },
                { membership_id: "restaurant-admin", branch_id: null }
            ] };
        },
        release() {}
    };
    t.mock.method(pool, "connect", async () => client);
    const staff = await service.listRestaurantStaff({ firebaseUid: "firebase-admin", restaurantId });
    assert.deepEqual(staff.map((entry) => entry.membership_id), [
        "all-branch-a", "all-branch-b", "restaurant-admin"
    ]);
});

test("single-branch Manager lists staff only for the assigned branch", async (t) => {
    const client = {
        async query(sql, params) {
            const statement = sql.trim();
            if (statement.startsWith("INSERT INTO notifications")) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT DISTINCT u.id AS user_id")) return { rows: [] };
            if (statement.startsWith("SELECT r.id")) {
                assertStaffAccessSql(statement);
                assert.deepEqual(params, ["firebase-manager", restaurantId]);
                return { rows: [{ id: restaurantId, role: "manager", branch_id: branchId }] };
            }
            assert.match(statement, /rm\.branch_id = ANY\(\$2::uuid\[\]\)/);
            assert.deepEqual(params, [restaurantId, [branchId]]);
            return { rows: [{ membership_id: "assigned-staff", branch_id: branchId }] };
        },
        release() {}
    };
    t.mock.method(pool, "connect", async () => client);
    const staff = await service.listRestaurantStaff({ firebaseUid: "firebase-manager", restaurantId });
    assert.deepEqual(staff.map((entry) => entry.branch_id), [branchId]);
});

test("multi-branch Manager lists staff only across assigned branches", async (t) => {
    const client = {
        async query(sql, params) {
            const statement = sql.trim();
            if (statement.startsWith("INSERT INTO notifications")) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT DISTINCT u.id AS user_id")) return { rows: [] };
            if (statement.startsWith("SELECT r.id")) {
                assertStaffAccessSql(statement);
                return { rows: [
                    { id: restaurantId, role: "manager", branch_id: branchId },
                    { id: restaurantId, role: "manager", branch_id: secondBranchId }
                ] };
            }
            assert.match(statement, /rm\.branch_id = ANY\(\$2::uuid\[\]\)/);
            assert.deepEqual(params, [restaurantId, [branchId, secondBranchId]]);
            return { rows: [
                { membership_id: "assigned-a", branch_id: branchId },
                { membership_id: "assigned-b", branch_id: secondBranchId }
            ] };
        },
        release() {}
    };
    t.mock.method(pool, "connect", async () => client);
    const staff = await service.listRestaurantStaff({ firebaseUid: "firebase-multi-manager", restaurantId });
    assert.deepEqual(staff.map((entry) => entry.branch_id), [branchId, secondBranchId]);
});

test("unscoped or inactive Managers cannot list restaurant staff", async (t) => {
    for (const [label, rows] of [["unscoped", []], ["inactive", []]]) {
        await t.test(label, async (st) => {
            const client = {
                async query(sql) {
                    assert.match(sql, /r\.status = 'active'/);
                    assert.match(sql, /rm\.status = 'active'/);
                    assert.match(sql, /rm\.role = 'manager' AND rm\.branch_id = b\.id/);
                    return { rows };
                },
                release() {}
            };
            st.mock.method(pool, "connect", async () => client);
            await assert.rejects(
                service.listRestaurantStaff({ firebaseUid: `firebase-${label}`, restaurantId }),
                (error) => error.status === 403
            );
        });
    }
});

test("Manager cannot access staff for another restaurant", async (t) => {
    const client = {
        async query(_sql, params) {
            assertStaffAccessSql(_sql);
            assert.deepEqual(params, ["firebase-manager", otherRestaurantId]);
            return { rows: [] };
        },
        release() {}
    };
    t.mock.method(pool, "connect", async () => client);
    await assert.rejects(
        service.listRestaurantStaff({ firebaseUid: "firebase-manager", restaurantId: otherRestaurantId }),
        (error) => error.status === 403
    );
});

test("Manager cannot create a staff membership in an unassigned branch", async (t) => {
    const statements = [];
    const client = {
        async query(sql) {
            const statement = sql.trim();
            if (statement.startsWith("INSERT INTO notifications")) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT DISTINCT u.id AS user_id")) return { rows: [] };
            statements.push(statement);
            if (["BEGIN", "ROLLBACK"].includes(statement)) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT r.id")) {
                assertStaffAccessSql(statement);
                return { rows: [{ id: restaurantId, role: "manager", branch_id: branchId }] };
            }
            assert.fail(`Unexpected SQL after Manager scope check: ${statement}`);
        },
        release() {}
    };
    t.mock.method(pool, "connect", async () => client);
    await assert.rejects(
        service.createStaffMembership({
            firebaseUid: "firebase-manager", restaurantId, email: targetStaffUser.email,
            role: "cook", branchId: unassignedBranchId
        }),
        (error) => error.status === 403
    );
    assert.equal(statements.some((sql) => sql.startsWith("INSERT INTO restaurant_memberships")), false);
    assert.equal(statements.at(-1), "ROLLBACK");
});

test("Manager cannot create an unscoped restaurant-wide Admin membership", async (t) => {
    const client = {
        async query(sql) {
            const statement = sql.trim();
            if (statement.startsWith("INSERT INTO notifications")) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT DISTINCT u.id AS user_id")) return { rows: [] };
            if (["BEGIN", "ROLLBACK"].includes(statement)) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT r.id")) {
                assertStaffAccessSql(statement);
                return { rows: [{ id: restaurantId, role: "manager", branch_id: branchId }] };
            }
            assert.fail(`Unexpected SQL after Manager scope check: ${statement}`);
        },
        release() {}
    };
    t.mock.method(pool, "connect", async () => client);
    await assert.rejects(
        service.createStaffMembership({
            firebaseUid: "firebase-manager", restaurantId, email: targetStaffUser.email,
            role: "admin", branchId: null
        }),
        (error) => error.status === 403
    );
});

test("Manager cannot update a target membership outside assigned branches", async (t) => {
    const statements = [];
    const client = {
        async query(sql) {
            const statement = sql.trim();
            if (statement.startsWith("INSERT INTO notifications")) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT DISTINCT u.id AS user_id")) return { rows: [] };
            statements.push(statement);
            if (["BEGIN", "ROLLBACK"].includes(statement)) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT r.id")) {
                assertStaffAccessSql(statement);
                return { rows: [{ id: restaurantId, role: "manager", branch_id: branchId }] };
            }
            if (statement.startsWith("SELECT id, user_id, role, branch_id, status")) {
                return { rows: [{ id: membershipId, user_id: "target-user", role: "cook", branch_id: unassignedBranchId, status: "active" }] };
            }
            assert.fail(`Unexpected SQL after target membership scope check: ${statement}`);
        },
        release() {}
    };
    t.mock.method(pool, "connect", async () => client);
    await assert.rejects(
        service.updateStaffMembership({
            firebaseUid: "firebase-manager", restaurantId, membershipId, changes: { status: "inactive" }
        }),
        (error) => error.status === 403
    );
    assert.equal(statements.some((sql) => sql.startsWith("UPDATE restaurant_memberships SET")), false);
    assert.equal(statements.at(-1), "ROLLBACK");
});

test("Manager cannot move an assigned target membership to an unassigned branch", async (t) => {
    const statements = [];
    const client = {
        async query(sql) {
            const statement = sql.trim();
            if (statement.startsWith("INSERT INTO notifications")) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT DISTINCT u.id AS user_id")) return { rows: [] };
            statements.push(statement);
            if (["BEGIN", "ROLLBACK"].includes(statement)) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT r.id")) {
                return { rows: [{ id: restaurantId, role: "manager", branch_id: branchId }] };
            }
            if (statement.startsWith("SELECT id, user_id, role, branch_id, status")) {
                return { rows: [{ id: membershipId, user_id: "target-user", role: "cook", branch_id: branchId, status: "active" }] };
            }
            assert.fail(`Unexpected SQL after requested branch scope check: ${statement}`);
        },
        release() {}
    };
    t.mock.method(pool, "connect", async () => client);
    await assert.rejects(
        service.updateStaffMembership({
            firebaseUid: "firebase-manager", restaurantId, membershipId,
            changes: { branchId: unassignedBranchId }
        }),
        (error) => error.status === 403
    );
    assert.equal(statements.some((sql) => sql.startsWith("UPDATE restaurant_memberships SET")), false);
    assert.equal(statements.at(-1), "ROLLBACK");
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
            if (statement.startsWith("INSERT INTO notifications")) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT DISTINCT u.id AS user_id")) return { rows: [] };
            statements.push(statement);
            if (["BEGIN", "COMMIT", "ROLLBACK"].includes(statement)) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT r.id")) {
                assertStaffAccessSql(statement);
                return { rows: [{ id: restaurantId, role: "admin", branch_id: null }] };
            }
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
            if (statement.startsWith("INSERT INTO notifications")) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT DISTINCT u.id AS user_id")) return { rows: [] };
            statements.push(statement);
            if (statement === "BEGIN" || statement === "ROLLBACK") return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT r.id")) {
                assertStaffAccessSql(statement);
                return { rows: [{ id: restaurantId, role: "admin", branch_id: null }] };
            }
            if (statement.startsWith("SELECT id, user_id, role, branch_id, status")) {
                return { rows: [{ id: membershipId, user_id: "admin-user", role: "admin", branch_id: null, status: "active" }] };
            }
            if (statement.startsWith("SELECT 1 FROM branches")) return { rowCount: 1, rows: [{ ok: 1 }] };
            if (statement.startsWith("SELECT firebase_uid, email FROM users")) {
                return { rows: [{ firebase_uid: "firebase-admin-user", email: "admin@example.test" }] };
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

test("deactivating a cashier succeeds when no active restaurant-wide Admin exists", async (t) => {
    const statements = [];
    const client = {
        async query(sql) {
            const statement = sql.trim();
            if (statement.startsWith("INSERT INTO notifications")) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT DISTINCT u.id AS user_id")) return { rows: [] };
            statements.push(statement);
            if (["BEGIN", "COMMIT", "ROLLBACK"].includes(statement)) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT r.id")) {
                assertStaffAccessSql(statement);
                return { rows: [{ id: restaurantId, role: "admin", branch_id: null }] };
            }
            if (statement.startsWith("SELECT id, user_id, role, branch_id, status")) {
                return { rows: [{ id: membershipId, user_id: "cashier-user", role: "cashier", branch_id: branchId, status: "active" }] };
            }
            if (statement.startsWith("SELECT 1 FROM branches")) return { rowCount: 1, rows: [{ ok: 1 }] };
            if (statement.startsWith("UPDATE restaurant_memberships SET")) return { rowCount: 1, rows: [] };
            if (statement.startsWith("SELECT rm.id AS membership_id")) {
                return { rows: [{ membership_id: membershipId, restaurant_id: restaurantId,
                    branch_id: branchId, role: "cashier", status: "inactive", user_id: "cashier-user" }] };
            }
            assert.fail(`Unexpected SQL: ${statement}`);
        },
        release() { statements.push("RELEASE"); }
    };
    t.mock.method(pool, "connect", async () => client);
    const staff = await service.deactivateStaffMembership({ firebaseUid: "firebase-admin", restaurantId, membershipId });
    assert.equal(staff.role, "cashier");
    assert.equal(staff.status, "inactive");
    assert.equal(statements.some((sql) => sql.startsWith("SELECT COUNT(*)::int")), false);
    assert.equal(statements.at(-2), "COMMIT");
});

test("changing the final active Admin to a non-Admin role rolls back the membership change", async (t) => {
    const statements = [];
    const client = {
        async query(sql) {
            const statement = sql.trim();
            if (statement.startsWith("INSERT INTO notifications")) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT DISTINCT u.id AS user_id")) return { rows: [] };
            statements.push(statement);
            if (statement === "BEGIN" || statement === "ROLLBACK") return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT r.id")) {
                assertStaffAccessSql(statement);
                return { rows: [{ id: restaurantId, role: "admin", branch_id: null }] };
            }
            if (statement.startsWith("SELECT id, user_id, role, branch_id, status")) {
                return { rows: [{ id: membershipId, user_id: "admin-user", role: "admin", branch_id: null, status: "active" }] };
            }
            if (statement.startsWith("SELECT 1 FROM branches")) return { rowCount: 1, rows: [{ ok: 1 }] };
            if (statement.startsWith("SELECT firebase_uid, email FROM users")) {
                return { rows: [{ firebase_uid: "firebase-admin-user", email: "admin@example.test" }] };
            }
            if (statement.startsWith("UPDATE restaurant_memberships SET")) return { rowCount: 1, rows: [] };
            if (statement.startsWith("SELECT COUNT(*)::int")) return { rows: [{ count: 0 }] };
            assert.fail(`Unexpected SQL: ${statement}`);
        },
        release() { statements.push("RELEASE"); }
    };
    t.mock.method(pool, "connect", async () => client);
    t.mock.method(auth, "getUser", async (uid) => ({ uid, email: "admin@example.test", emailVerified: true, disabled: false }));
    await assert.rejects(
        service.updateStaffMembership({ firebaseUid: "firebase-admin", restaurantId, membershipId, changes: { role: "manager", branchId } }),
        (error) => error.status === 409 && /at least one active Admin/.test(error.message)
    );
    assert.ok(statements.some((sql) => sql.startsWith("UPDATE restaurant_memberships SET")));
    assert.equal(statements.at(-2), "ROLLBACK");
    assert.equal(statements.at(-1), "RELEASE");
});

test("Admin memberships can be scoped to an assigned active branch", async (t) => {
    const statements = [];
    const client = {
        async query(sql) {
            const statement = sql.trim();
            if (statement.startsWith("INSERT INTO notifications")) return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT DISTINCT u.id AS user_id")) return { rows: [] };
            statements.push(statement);
            if (statement === "BEGIN" || statement === "ROLLBACK") return { rowCount: 0, rows: [] };
            if (statement.startsWith("SELECT r.id")) {
                assertStaffAccessSql(statement);
                return { rows: [{ id: restaurantId, role: "admin", branch_id: null }] };
            }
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
