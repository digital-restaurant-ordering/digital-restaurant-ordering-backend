import { createHmac, randomBytes, scrypt as scryptCallback, timingSafeEqual, randomUUID } from "node:crypto";
import { promisify } from "node:util";
import pool from "../../config/database.js";

const scrypt = promisify(scryptCallback);
const TOKEN_TTL_SECONDS = 60 * 60 * 24 * 7;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function tokenSecret() {
    const secret = process.env.AUTH_TOKEN_SECRET;
    if (!secret || secret.length < 32) throw new Error("AUTH_TOKEN_SECRET must be set to at least 32 characters.");
    return secret;
}

export function issueToken(user) {
    const now = Math.floor(Date.now() / 1000);
    const tokenVersion = Number.isInteger(user.local_token_version) ? user.local_token_version : 0;
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const input = `${encode({ alg: "HS256", typ: "JWT" })}.${encode({ sub: user.auth_uid, email: user.email, name: user.full_name, iat: now, ver: tokenVersion, exp: now + TOKEN_TTL_SECONDS })}`;
    return `${input}.${createHmac("sha256", tokenSecret()).update(input).digest("base64url")}`;
}

export function verifyToken(token) {
    const parts = token.split(".");
    if (parts.length !== 3) throw new Error("Invalid token.");
    const input = `${parts[0]}.${parts[1]}`;
    const expected = createHmac("sha256", tokenSecret()).update(input).digest();
    const supplied = Buffer.from(parts[2], "base64url");
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) throw new Error("Invalid token.");
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    if (payload.exp <= Math.floor(Date.now() / 1000) || typeof payload.sub !== "string") throw new Error("Expired token.");
    const tokenVersion = payload.ver ?? 0;
    if (!Number.isInteger(tokenVersion) || tokenVersion < 0) throw new Error("Invalid token.");
    return { uid: payload.sub, email: payload.email || null, name: payload.name || null, tokenVersion };
}

export async function isLocalTokenRevoked(uid, tokenVersion, dbPool = pool) {
    const { rows } = await dbPool.query(
        "SELECT local_token_version FROM users WHERE firebase_uid = $1 LIMIT 1",
        [uid]
    );
    return rows.length === 0 || rows[0].local_token_version !== tokenVersion;
}

export async function revokeLocalTokens(uid, dbPool = pool) {
    const { rowCount } = await dbPool.query(
        "UPDATE users SET local_token_version = local_token_version + 1 WHERE firebase_uid = $1",
        [uid]
    );
    return rowCount > 0;
}

async function hashPassword(password, salt = randomBytes(16).toString("hex")) {
    const derived = await scrypt(password, salt, 64);
    return { salt, hash: derived.toString("hex") };
}

export async function setPasswordForExistingUser(firebaseUid, password) {
    if (typeof password !== "string" || password.length < 8 || password.length > 200) {
        throw Object.assign(new Error("Password must be between 8 and 200 characters."), { status: 400 });
    }
    const { salt, hash } = await hashPassword(password);
    const updated = await pool.query(
        `UPDATE users
         SET password_salt = $2, password_hash = $3, updated_at = NOW()
         WHERE firebase_uid = $1
           AND password_salt IS NULL
           AND password_hash IS NULL
         RETURNING id`,
        [firebaseUid, salt, hash]
    );
    if (updated.rows[0]) return;

    const existing = await pool.query(
        `SELECT password_salt, password_hash FROM users WHERE firebase_uid = $1`,
        [firebaseUid]
    );
    if (!existing.rows[0]) {
        throw Object.assign(new Error("User profile not found."), { status: 404 });
    }
    throw Object.assign(new Error("A local password is already set for this account."), { status: 409 });
}

export async function registerAccount({ email, password, full_name }) {
    const normalizedEmail = String(email || "").trim().toLowerCase();
    if (!EMAIL.test(normalizedEmail)) throw Object.assign(new Error("Enter a valid email address."), { status: 400 });
    if (typeof password !== "string" || password.length < 8 || password.length > 200) throw Object.assign(new Error("Password must be between 8 and 200 characters."), { status: 400 });
    const name = String(full_name || "").trim();
    if (!name || name.length > 150) throw Object.assign(new Error("Full name is required (maximum 150 characters)."), { status: 400 });
    const { salt, hash } = await hashPassword(password);
    const uid = randomUUID();
    try {
        const { rows } = await pool.query(
        `INSERT INTO users (firebase_uid, email, full_name, password_salt, password_hash)
             VALUES ($1, $2, $3, $4, $5)
             RETURNING id, firebase_uid AS auth_uid, email, full_name, phone, avatar_url,
                       created_at, updated_at, local_token_version`,
            [uid, normalizedEmail, name, salt, hash]
        );
        return rows[0];
    } catch (error) {
        if (error.code === "23505") throw Object.assign(new Error("An account with this email already exists."), { status: 409 });
        throw error;
    }
}

export async function loginAccount({ email, password }) {
    const normalizedEmail = String(email || "").trim().toLowerCase();
    if (!EMAIL.test(normalizedEmail) || typeof password !== "string") throw Object.assign(new Error("Email or password is incorrect."), { status: 401 });
    const { rows } = await pool.query(
        `SELECT id, firebase_uid AS auth_uid, email, full_name, phone, avatar_url,
                password_salt, password_hash, created_at, updated_at, local_token_version
         FROM users WHERE lower(email) = $1 LIMIT 1`, [normalizedEmail]
    );
    const user = rows[0];
    if (!user?.password_salt || !user?.password_hash) throw Object.assign(new Error("This account has no local password yet. Ask an administrator to enable password login."), { status: 401 });
    const { hash } = await hashPassword(password, user.password_salt);
    const expected = Buffer.from(user.password_hash, "hex");
    const actual = Buffer.from(hash, "hex");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw Object.assign(new Error("Email or password is incorrect."), { status: 401 });
    delete user.password_salt;
    delete user.password_hash;
    return user;
}
