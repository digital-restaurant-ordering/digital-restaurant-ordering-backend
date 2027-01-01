import test from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL ??= "postgresql://test:test@127.0.0.1:1/test";
process.env.FIREBASE_PROJECT_ID ??= "authorization-tests";
process.env.DOTENV_CONFIG_PATH = "NUL";

const [{ default: pool }, { authorize }] = await Promise.all([
    import("../../src/config/database.js"),
    import("../../src/middleware/authorize.js")
]);

const restaurantA = "018f47c2-7b2a-7cc3-8a9e-123456789abc";
const restaurantB = "018f47c2-7b2a-7cc3-8a9e-123456789abd";
const branchA = "018f47c2-7b2a-7cc3-8a9e-123456789abe";
const branchB = "018f47c2-7b2a-7cc3-8a9e-123456789abf";

function response() {
    return {
        statusCode: 200,
        body: null,
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; }
    };
}

async function checkAccess(t, { role, branchId = branchA, restaurantId = restaurantA, rows }) {
    const query = t.mock.method(pool, "query", async (sql, params) => {
        assert.match(sql, /r\.status = 'active'/);
        assert.match(sql, /b\.status = 'active'/);
        assert.match(sql, /rm\.status = 'active'/);
        assert.match(sql, /rm\.role = 'admin' AND \(rm\.branch_id IS NULL OR rm\.branch_id = b\.id\)/);
        assert.match(sql, /rm\.role = 'manager' AND rm\.branch_id = b\.id/);
        assert.deepEqual(params, ["staff-user", restaurantId, [role], branchId]);
        return { rows };
    });
    const res = response();
    let nextCalled = false;
    await authorize(role)({
        user: { uid: "staff-user" },
        params: { restaurantId, branchId },
        body: {}
    }, res, () => { nextCalled = true; });
    assert.equal(query.mock.callCount(), 1);
    return { res, nextCalled };
}

test("restaurant-wide Admin can access an active branch of their restaurant", async (t) => {
    const result = await checkAccess(t, { role: "admin", rows: [{ ok: 1 }] });
    assert.equal(result.nextCalled, true);
});

test("branch-scoped Admin can access only the assigned active branch", async (t) => {
    const assigned = await checkAccess(t, { role: "admin", branchId: branchA, rows: [{ ok: 1 }] });
    assert.equal(assigned.nextCalled, true);
    const unassigned = await checkAccess(t, { role: "admin", branchId: branchB, rows: [] });
    assert.equal(unassigned.nextCalled, false);
    assert.equal(unassigned.res.statusCode, 403);
});

test("Manager can access an assigned active branch and not an unassigned branch", async (t) => {
    const assigned = await checkAccess(t, { role: "manager", branchId: branchA, rows: [{ ok: 1 }] });
    assert.equal(assigned.nextCalled, true);
    const unassigned = await checkAccess(t, { role: "manager", branchId: branchB, rows: [] });
    assert.equal(unassigned.nextCalled, false);
    assert.equal(unassigned.res.statusCode, 403);
});

test("unscoped Manager receives no branch access", async (t) => {
    const result = await checkAccess(t, { role: "manager", rows: [] });
    assert.equal(result.nextCalled, false);
    assert.equal(result.res.statusCode, 403);
});

test("inactive memberships and suspended restaurants are denied by active-state SQL guards", async (t) => {
    const inactiveMembership = await checkAccess(t, { role: "manager", rows: [] });
    assert.equal(inactiveMembership.nextCalled, false);
    const suspendedRestaurant = await checkAccess(t, { role: "admin", rows: [] });
    assert.equal(suspendedRestaurant.nextCalled, false);
});

test("an active membership does not authorize an inactive branch", async (t) => {
    const result = await checkAccess(t, { role: "admin", branchId: branchA, rows: [] });
    assert.equal(result.nextCalled, false);
    assert.equal(result.res.statusCode, 403);
});

test("cross-restaurant access is denied", async (t) => {
    const result = await checkAccess(t, { role: "manager", restaurantId: restaurantB, rows: [] });
    assert.equal(result.nextCalled, false);
    assert.equal(result.res.statusCode, 403);
});

test("branch authorization uses route branch over a conflicting body branch", async (t) => {
    const query = t.mock.method(pool, "query", async (_sql, params) => {
        assert.deepEqual(params, ["staff-user", restaurantA, ["manager"], branchA]);
        return { rows: [{ ok: 1 }] };
    });
    const res = response();
    let nextCalled = false;
    await authorize("manager")({
        user: { uid: "staff-user" },
        params: { restaurantId: restaurantA, branchId: branchA },
        body: { branch_id: branchB }
    }, res, () => { nextCalled = true; });
    assert.equal(nextCalled, true);
    assert.equal(query.mock.callCount(), 1);
});
