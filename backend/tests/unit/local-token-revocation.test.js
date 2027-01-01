import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";

process.env.DATABASE_URL ??= "postgresql://test:test@127.0.0.1:1/test";
process.env.FIREBASE_PROJECT_ID ??= "local-token-revocation-tests";
process.env.AUTH_TOKEN_SECRET = "unit-test-auth-token-secret-at-least-32-chars";
process.env.DOTENV_CONFIG_PATH = "NUL";

const [{ issueToken, verifyToken, revokeLocalTokens }, { authenticate }, { default: pool }, { auth }] = await Promise.all([
    import("../../src/modules/users/password-auth.js"),
    import("../../src/middleware/authenticate.js"),
    import("../../src/config/database.js"),
    import("../../src/config/firebase-admin.js")
]);

function response() { return { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } }; }
function tokenWithExpiry(exp) {
    const enc = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const input = `${enc({ alg: "HS256", typ: "JWT" })}.${enc({ sub: "local-user", iat_ms: Date.now() - 60_000, exp })}`;
    return `${input}.${createHmac("sha256", process.env.AUTH_TOKEN_SECRET).update(input).digest("base64url")}`;
}

test("valid local token passes authentication and checks account token version", async (t) => {
    const user = { auth_uid: "local-user", email: "local@example.test", full_name: "Local" };
    const token = issueToken(user);
    const query = t.mock.method(pool, "query", async (sql, params) => {
        assert.match(sql, /SELECT local_token_version/);
        assert.deepEqual(params, ["local-user"]);
        assert.equal(verifyToken(token).tokenVersion, 0);
        return { rows: [{ local_token_version: 0 }] };
    });
    const req = { headers: { authorization: `Bearer ${token}` } }; let nextCalled = false;
    await authenticate(req, response(), () => { nextCalled = true; });
    assert.equal(nextCalled, true);
    assert.equal(req.user.authProvider, "local");
    assert.equal(query.mock.callCount(), 1);
});

test("revoked local token is rejected and logout advances the account cutoff", async (t) => {
    const token = issueToken({ auth_uid: "local-user", email: "local@example.test", full_name: "Local" });
    const query = t.mock.method(pool, "query", async (sql) => sql.startsWith("UPDATE users")
        ? { rowCount: 1, rows: [] } : { rows: [{ local_token_version: 1 }] });
    const res = response(); let nextCalled = false;
    await authenticate({ headers: { authorization: `Bearer ${token}` } }, res, () => { nextCalled = true; });
    assert.equal(res.statusCode, 401);
    assert.equal(nextCalled, false);
    assert.equal(await revokeLocalTokens("local-user"), true);
    assert.match(query.mock.calls[1].arguments[0], /local_token_version = local_token_version \+ 1/);
});

test("expired local token is rejected", async (t) => {
    t.mock.method(auth, "verifyIdToken", async () => { throw Object.assign(new Error("expired"), { code: "auth/id-token-expired" }); });
    const res = response(); let nextCalled = false;
    await authenticate({ headers: { authorization: `Bearer ${tokenWithExpiry(Math.floor(Date.now() / 1000) - 1)}` } }, res, () => { nextCalled = true; });
    assert.equal(res.statusCode, 401);
    assert.equal(nextCalled, false);
});
