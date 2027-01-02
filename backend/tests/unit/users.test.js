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
            assert.deepEqual(params, ["auth-subject"]);
            return { rows: [{ id: "database-user-id", firebase_uid: "auth-subject" }] };
        }
        assert.match(sql, /FROM restaurant_memberships rm/);
        assert.match(sql, /rm\.user_id = \$1/);
        assert.match(sql, /r\.image_url/);
        assert.match(sql, /r\.status AS restaurant_status/);
        assert.match(sql, /b\.status AS branch_status/);
        assert.doesNotMatch(sql, /rm\.status\s*=\s*'active'/);
        assert.doesNotMatch(sql, /r\.status\s*=\s*'active'/);
        assert.doesNotMatch(sql, /b\.status\s*=\s*'active'/);
        assert.deepEqual(params, ["database-user-id"]);
        return { rows: memberships };
    });
    return query;
}

test("customer with no memberships receives an empty array", async (t) => {
    const query = profileAndMembershipQueries(t, []);
    const res = response();
    await getMyMemberships({ user: { uid: "auth-subject" } }, res);
    assert.deepEqual(res.body, { success: true, memberships: [] });
    assert.equal(query.mock.callCount(), 2);
});

test("returns active membership on an active branch with both statuses", async (t) => {
    const membership = {
        id: "m-active", restaurant_id: "r-active", restaurant_name: "Delish", image_url: null, restaurant_status: "active",
        branch_id: "b-active", branch_name: "Central", branch_status: "active", role: "cook", status: "active"
    };
    profileAndMembershipQueries(t, [membership]);
    const res = response();
    await getMyMemberships({ user: { uid: "auth-subject" } }, res);
    assert.deepEqual(res.body.memberships, [membership]);
});

test("keeps an active membership for an inactive branch visible with its branch status", async (t) => {
    const membership = {
        id: "m-branch-disabled", restaurant_id: "r-active", restaurant_name: "Delish",
        image_url: "https://cdn.example.test/delish.jpg", restaurant_status: "active",
        branch_id: "b-inactive", branch_name: "Closed", branch_status: "inactive", role: "manager", status: "active"
    };
    profileAndMembershipQueries(t, [membership]);
    const res = response();
    await getMyMemberships({ user: { uid: "auth-subject" } }, res);
    assert.deepEqual(res.body.memberships, [membership]);
    assert.equal(res.body.memberships[0].status, "active");
    assert.equal(res.body.memberships[0].branch_status, "inactive");
});

test("keeps inactive membership status distinct from active memberships", async (t) => {
    const memberships = [
        { id: "m-on", restaurant_id: "r1", image_url: null, restaurant_status: "active", branch_id: "b1", branch_status: "active", role: "cook", status: "active" },
        { id: "m-off", restaurant_id: "r1", image_url: null, restaurant_status: "active", branch_id: "b1", branch_status: "active", role: "manager", status: "inactive" }
    ];
    profileAndMembershipQueries(t, memberships);
    const res = response();
    await getMyMemberships({ user: { uid: "auth-subject" } }, res);
    assert.deepEqual(res.body.memberships, memberships);
});

test("keeps memberships for suspended restaurants visible but labeled", async (t) => {
    const membership = {
        id: "m-suspended", restaurant_id: "r-suspended", restaurant_name: "Suspended",
        image_url: null, restaurant_status: "suspended",
        branch_id: "b-suspended", branch_name: "Branch", branch_status: "active", role: "admin", status: "active"
    };
    profileAndMembershipQueries(t, [membership]);
    const res = response();
    await getMyMemberships({ user: { uid: "auth-subject" } }, res);
    assert.deepEqual(res.body.memberships, [membership]);
});

test("membership rows remain scoped to the authenticated user's database ID", async (t) => {
    const query = profileAndMembershipQueries(t, []);
    await getMyMemberships({ user: { uid: "auth-subject" } }, response());
    assert.deepEqual(query.mock.calls[1].arguments[1], ["database-user-id"]);
    assert.equal(query.mock.calls.some(({ arguments: args }) => args[1]?.includes("other-user-id")), false);
});

test("requires a bearer token before accessing memberships", async () => {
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
