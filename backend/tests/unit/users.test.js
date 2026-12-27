import test from "node:test";
import assert from "node:assert/strict";

process.env.FIREBASE_PROJECT_ID ??= "unit-test-project";
process.env.DATABASE_URL = "postgresql://test:test@127.0.0.1:1/test";
process.env.DOTENV_CONFIG_PATH = "NUL";

const [{ getMyMemberships }, { default: pool }, { authenticate }, { auth }] = await Promise.all([
    import("../../src/modules/users/user.controller.js"),
    import("../../src/config/database.js"),
    import("../../src/middleware/authenticate.js"),
    import("../../src/config/firebase-admin.js")
]);

function response() {
    return {
        statusCode: 200,
        body: null,
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; }
    };
}

function profileAndMembershipQueries(t, memberships) {
    const query = t.mock.method(pool, "query", async (sql, params) => {
        if (sql.includes("FROM users") && sql.includes("firebase_uid")) {
            assert.deepEqual(params, ["firebase-user"]);
            return { rows: [{ id: "database-user-id", firebase_uid: "firebase-user" }] };
        }
        assert.match(sql, /FROM restaurant_memberships rm/);
        assert.match(sql, /rm\.user_id = \$1/);
        assert.match(sql, /rm\.status = 'active'/);
        assert.match(sql, /r\.status = 'active'/);
        assert.match(sql, /rm\.branch_id IS NULL OR b\.id IS NOT NULL/);
        assert.deepEqual(params, ["database-user-id"]);
        return { rows: memberships };
    });
    return query;
}

test("returns an empty membership list for an authenticated user with no staff memberships", async (t) => {
    const query = profileAndMembershipQueries(t, []);
    const res = response();
    await getMyMemberships({ user: { uid: "firebase-user" } }, res);
    assert.deepEqual(res.body, { success: true, memberships: [] });
    assert.equal(query.mock.callCount(), 2);
});

test("returns one active membership with its branch scope", async (t) => {
    const activeMembership = {
        id: "membership-1", restaurant_id: "restaurant-1", restaurant_name: "Delish",
        branch_id: "branch-1", branch_name: "Central", role: "cook", status: "active"
    };
    profileAndMembershipQueries(t, [activeMembership]);
    const res = response();
    await getMyMemberships({ user: { uid: "firebase-user" } }, res);
    assert.deepEqual(res.body.memberships, [activeMembership]);
});

test("returns multiple active memberships without combining their restaurant or branch scope", async (t) => {
    const memberships = [
        { id: "membership-1", restaurant_id: "restaurant-1", restaurant_name: "Delish", branch_id: null, branch_name: null, role: "admin", status: "active" },
        { id: "membership-2", restaurant_id: "restaurant-2", restaurant_name: "Noodle House", branch_id: "branch-2", branch_name: "Riverside", role: "server", status: "active" }
    ];
    profileAndMembershipQueries(t, memberships);
    const res = response();
    await getMyMemberships({ user: { uid: "firebase-user" } }, res);
    assert.deepEqual(res.body.memberships, memberships);
});

test("resolves memberships only through the authenticated user's database id", async (t) => {
    const query = profileAndMembershipQueries(t, []);
    const res = response();
    await getMyMemberships({ user: { uid: "firebase-user" } }, res);
    assert.deepEqual(query.mock.calls[1].arguments[1], ["database-user-id"]);
    assert.equal(query.mock.calls.some(({ arguments: args }) => args[1]?.includes("other-user-id")), false);
});

test("the membership query excludes inactive membership, restaurant, and branch records", async (t) => {
    const query = profileAndMembershipQueries(t, []);
    await getMyMemberships({ user: { uid: "firebase-user" } }, response());
    const sql = query.mock.calls[1].arguments[0];
    assert.match(sql, /rm\.status = 'active'/);
    assert.match(sql, /r\.status = 'active'/);
    assert.match(sql, /b\.status = 'active'/);
});

test("requires a Firebase token before accessing memberships", async () => {
    let nextCalled = false;
    const res = response();
    await authenticate({ headers: {} }, res, () => { nextCalled = true; });
    assert.equal(res.statusCode, 401);
    assert.equal(nextCalled, false);
});

test("rejects an invalid or expired Firebase token", async (t) => {
    t.mock.method(auth, "verifyIdToken", async () => {
        throw Object.assign(new Error("expired"), { code: "auth/id-token-expired" });
    });
    let nextCalled = false;
    const res = response();
    await authenticate({ headers: { authorization: "Bearer invalid-token" } }, res, () => { nextCalled = true; });
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.success, false);
    assert.equal(nextCalled, false);
});

test("rejects a disabled Firebase user with HTTP 401", async (t) => {
    t.mock.method(auth, "verifyIdToken", async () => {
        throw Object.assign(new Error("disabled"), { code: "auth/user-disabled" });
    });
    let nextCalled = false;
    const res = response();
    await authenticate({ headers: { authorization: "Bearer disabled-user-token" } }, res, () => { nextCalled = true; });
    assert.equal(res.statusCode, 401);
    assert.deepEqual(res.body, {
        success: false,
        message: "Invalid or expired authentication token."
    });
    assert.equal(nextCalled, false);
});
