import test from "node:test";
import assert from "node:assert/strict";
import { scryptSync } from "node:crypto";

process.env.DATABASE_URL ??= "postgresql://test:test@127.0.0.1:1/test";
process.env.FIREBASE_PROJECT_ID ??= "auth-identity-tests";
process.env.AUTH_TOKEN_SECRET = "unit-test-auth-token-secret-at-least-32-chars";
process.env.DOTENV_CONFIG_PATH = "NUL";

const [
    { loginAccount, registerAccount, issueToken, verifyToken },
    { getMyProfile, getMyMemberships },
    { authenticate },
    { default: pool },
    { auth }
] = await Promise.all([
    import("../../src/modules/users/password-auth.js"),
    import("../../src/modules/users/user.controller.js"),
    import("../../src/middleware/authenticate.js"),
    import("../../src/config/database.js"),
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

test("local login token subject resolves the same database user for profile and memberships", async (t) => {
    const password = "correct horse battery staple";
    const salt = "test-salt-001";
    const authUid = "8cd1ae5a-a339-41a7-b9e9-04f805377ab9";
    const databaseUser = {
        id: "database-user-1", firebase_uid: authUid, email: "staff@example.test",
        full_name: "Branch Staff", phone: null, created_at: "now", updated_at: "now"
    };
    const calls = [];
    t.mock.method(pool, "query", async (sql, params) => {
        calls.push({ sql, params });
        if (sql.includes("WHERE lower(email) = $1")) {
            return { rows: [{
                id: databaseUser.id, auth_uid: authUid, email: databaseUser.email,
                full_name: databaseUser.full_name, phone: null, password_salt: salt,
                password_hash: scryptSync(password, salt, 64).toString("hex")
            }] };
        }
        if (sql.includes("SELECT local_token_version")) return { rows: [{ local_token_version: 0 }] };
        if (sql.includes("WHERE firebase_uid = $1")) return { rows: [databaseUser] };
        if (sql.includes("FROM restaurant_memberships rm")) return { rows: [] };
        assert.fail(`Unexpected query: ${sql}`);
    });

    const user = await loginAccount({ email: "STAFF@example.test", password });
    assert.equal(user.auth_uid, authUid);
    const token = issueToken(user);
    assert.equal(verifyToken(token).uid, authUid);

    const request = { headers: { authorization: `Bearer ${token}` }, user: null };
    await authenticate(request, response(), () => {});
    // Middleware mutates the request; this assertion anchors all downstream lookups.
    assert.equal(request.user.uid, authUid);
    const profileRes = response();
    await getMyProfile({ user: request.user }, profileRes);
    const membershipsRes = response();
    await getMyMemberships({ user: request.user }, membershipsRes);
    assert.equal(profileRes.body.user.id, databaseUser.id);
    assert.deepEqual(membershipsRes.body.memberships, []);
    assert.deepEqual(calls.filter(({ sql }) => sql.includes("WHERE firebase_uid = $1") && !sql.includes("local_token_version")).map(({ params }) => params), [[authUid], [authUid]]);
    assert.deepEqual(calls.find(({ sql }) => sql.includes("FROM restaurant_memberships rm")).params, [databaseUser.id]);
});

test("public registration inserts a user account without assigning staff memberships", async (t) => {
    const authUid = "67c68163-3933-4cc3-9d13-a681dcf6d2d9";
    const query = t.mock.method(pool, "query", async (sql, params) => {
        assert.match(sql, /INSERT INTO users/);
        assert.doesNotMatch(sql, /restaurant_memberships/);
        assert.equal(params[1], "new-customer@example.test");
        return { rows: [{ id: "new-user-id", auth_uid: authUid, email: params[1], full_name: params[2] }] };
    });
    const user = await registerAccount({ email: "New-Customer@example.test", password: "password-123", full_name: "New Customer" });
    assert.equal(user.auth_uid, authUid);
    assert.equal(verifyToken(issueToken(user)).uid, authUid);
    assert.equal(query.mock.callCount(), 1);
});

test("Firebase token subject resolves through the same database identity column", async (t) => {
    const firebaseUid = "legacy-firebase-uid";
    t.mock.method(auth, "verifyIdToken", async () => ({ uid: firebaseUid, email: "legacy@example.test", name: "Legacy User" }));
    const req = { headers: { authorization: "Bearer firebase-token" } };
    const res = response();
    let nextCalled = false;
    await authenticate(req, res, () => { nextCalled = true; });
    assert.equal(nextCalled, true);
    assert.equal(req.user.uid, firebaseUid);

    const query = t.mock.method(pool, "query", async (_sql, params) => {
        assert.deepEqual(params, [firebaseUid]);
        return { rows: [{ id: "legacy-db-user", firebase_uid: firebaseUid, email: "legacy@example.test" }] };
    });
    const profileRes = response();
    await getMyProfile({ user: req.user }, profileRes);
    assert.equal(profileRes.body.user.id, "legacy-db-user");
    assert.equal(query.mock.callCount(), 1);
});
