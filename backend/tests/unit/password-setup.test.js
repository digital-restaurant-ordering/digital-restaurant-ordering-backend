import test from "node:test";
import assert from "node:assert/strict";
import { scryptSync } from "node:crypto";

process.env.DATABASE_URL ??= "postgresql://test:test@127.0.0.1:1/test";
process.env.FIREBASE_PROJECT_ID ??= "password-setup-tests";
process.env.AUTH_TOKEN_SECRET = "unit-test-auth-token-secret-at-least-32-chars";
process.env.DOTENV_CONFIG_PATH = "NUL";

const [{ setPasswordForExistingUser, loginAccount, issueToken }, { setMyPassword }, { authenticate }, { default: pool }, { auth }] = await Promise.all([
  import("../../src/modules/users/password-auth.js"),
  import("../../src/modules/users/user.controller.js"),
  import("../../src/middleware/authenticate.js"),
  import("../../src/config/database.js"),
  import("../../src/config/firebase-admin.js"),
]);

function response() {
  return { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
}

async function firebaseRequest(t, uid = "legacy-firebase-user") {
  t.mock.method(auth, "verifyIdToken", async () => ({ uid, email: "legacy@example.test" }));
  const req = { headers: { authorization: "Bearer valid-firebase-token" }, body: { password: "local-password-123" } };
  const res = response();
  let nextCalled = false;
  await authenticate(req, res, () => { nextCalled = true; });
  assert.equal(nextCalled, true);
  return { req, res };
}

test("Firebase-authenticated existing user gets a scrypt password on the same user row", async (t) => {
  const { req, res } = await firebaseRequest(t);
  const query = t.mock.method(pool, "query", async (sql, params) => {
    assert.match(sql, /^\s*UPDATE users/);
    assert.match(sql, /WHERE firebase_uid = \$1/);
    assert.match(sql, /password_salt IS NULL/);
    assert.doesNotMatch(sql, /restaurant_memberships|INSERT INTO users/);
    assert.deepEqual(params.slice(0, 1), ["legacy-firebase-user"]);
    assert.equal(params[1].length, 32);
    assert.equal(params[2], scryptSync("local-password-123", params[1], 64).toString("hex"));
    return { rows: [{ id: "existing-user" }] };
  });
  await setMyPassword(req, res);
  assert.equal(req.user.authProvider, "firebase");
  assert.equal(res.statusCode, 200);
  assert.equal(query.mock.callCount(), 1);
});

test("invalid Firebase token is rejected before password setup", async (t) => {
  t.mock.method(auth, "verifyIdToken", async () => { throw Object.assign(new Error("invalid"), { code: "auth/invalid-id-token" }); });
  const res = response();
  let reachedController = false;
  await authenticate({ headers: { authorization: "Bearer bad-token" } }, res, () => { reachedController = true; });
  assert.equal(res.statusCode, 401);
  assert.equal(reachedController, false);
});

test("does not set password when the Firebase uid has no database user", async (t) => {
  const query = t.mock.method(pool, "query", async (sql) => sql.includes("UPDATE users") ? { rows: [] } : { rows: [] });
  await assert.rejects(setPasswordForExistingUser("missing-user", "local-password-123"), { status: 404 });
  assert.equal(query.mock.callCount(), 2);
});

test("rejects passwords outside the inclusive 8 to 200 character bounds without querying", async (t) => {
  const query = t.mock.method(pool, "query", async () => assert.fail("database should not be queried"));
  for (const password of ["1234567", "x".repeat(201), null]) {
    await assert.rejects(setPasswordForExistingUser("legacy-user", password), { status: 400 });
  }
  assert.equal(query.mock.callCount(), 0);
});

test("local bearer tokens cannot invoke Firebase password setup", async (t) => {
  const { req } = await firebaseRequest(t);
  req.user.authProvider = "local";
  const query = t.mock.method(pool, "query", async () => assert.fail("database should not be queried"));
  const res = response();
  await setMyPassword(req, res);
  assert.equal(res.statusCode, 403);
  assert.equal(query.mock.callCount(), 0);
});

test("existing local passwords are not overwritten and continue to authenticate", async (t) => {
  const oldPassword = "already-local-123";
  const salt = "existing-salt";
  const user = { id: "existing-user", auth_uid: "existing-uid", email: "legacy@example.test", password_salt: salt, password_hash: scryptSync(oldPassword, salt, 64).toString("hex") };
  const query = t.mock.method(pool, "query", async (sql) => {
    if (sql.includes("UPDATE users")) return { rows: [] };
    if (sql.includes("SELECT password_salt")) return { rows: [{ password_salt: salt, password_hash: user.password_hash }] };
    if (sql.includes("WHERE lower(email) = $1")) return { rows: [structuredClone(user)] };
    assert.fail(`Unexpected query: ${sql}`);
  });
  await assert.rejects(setPasswordForExistingUser("existing-uid", "new-local-password"), { status: 409 });
  assert.equal((await loginAccount({ email: user.email, password: oldPassword })).auth_uid, "existing-uid");
  assert.equal(query.mock.callCount(), 3);
});
