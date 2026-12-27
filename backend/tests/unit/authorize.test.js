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
const branchA = "018f47c2-7b2a-7cc3-8a9e-123456789abd";
const branchB = "018f47c2-7b2a-7cc3-8a9e-123456789abe";
const branchOtherRestaurant = "018f47c2-7b2a-7cc3-8a9e-123456789abf";

function response() {
    return {
        statusCode: 200,
        body: null,
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; }
    };
}

async function authorizeManager(t, branchId, membershipRows) {
    const query = t.mock.method(pool, "query", async (sql, params) => {
        assert.match(sql, /rm\.role = 'manager' AND rm\.branch_id = b\.id/);
        assert.match(sql, /rm\.status = 'active'/);
        assert.match(sql, /b\.restaurant_id = rm\.restaurant_id/);
        assert.deepEqual(params, ["firebase-manager", restaurantA, ["manager"], branchId]);
        return { rows: membershipRows };
    });
    const req = { user: { uid: "firebase-manager" }, params: { restaurantId: restaurantA, branchId }, body: {} };
    const res = response();
    let nextCalled = false;
    await authorize("manager")(req, res, () => { nextCalled = true; });
    return { query, req, res, nextCalled };
}

test("Manager can access an assigned branch", async (t) => {
    const result = await authorizeManager(t, branchA, [{ ok: 1 }]);
    assert.equal(result.nextCalled, true);
});

test("Manager can access a second assigned branch", async (t) => {
    const result = await authorizeManager(t, branchB, [{ ok: 1 }]);
    assert.equal(result.nextCalled, true);
});

test("Manager is denied an unassigned branch in the same restaurant", async (t) => {
    const result = await authorizeManager(t, branchB, []);
    assert.equal(result.nextCalled, false);
    assert.equal(result.res.statusCode, 403);
});

test("Manager is denied a branch in another restaurant", async (t) => {
    const result = await authorizeManager(t, branchOtherRestaurant, []);
    assert.equal(result.nextCalled, false);
    assert.equal(result.res.statusCode, 403);
});

test("inactive Manager membership is denied", async (t) => {
    const result = await authorizeManager(t, branchA, []);
    assert.equal(result.nextCalled, false);
    assert.equal(result.res.statusCode, 403);
});

test("branch authorization uses the route target instead of a different body branch", async (t) => {
    const query = t.mock.method(pool, "query", async (sql, params) => {
        assert.match(sql, /rm\.branch_id = b\.id/);
        assert.equal(params[3], branchA);
        return { rows: [{ ok: 1 }] };
    });
    const res = response();
    let nextCalled = false;
    await authorize("manager")({
        user: { uid: "firebase-manager" },
        params: { restaurantId: restaurantA, branchId: branchA },
        body: { branch_id: branchB }
    }, res, () => { nextCalled = true; });
    assert.equal(nextCalled, true);
    assert.equal(query.mock.callCount(), 1);
});
