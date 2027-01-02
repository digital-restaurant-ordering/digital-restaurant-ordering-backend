import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import express from "express";
import sharp from "sharp";

process.env.DATABASE_URL ??= "postgresql://test:test@127.0.0.1:1/test";
process.env.FIREBASE_PROJECT_ID ??= "user-avatar-tests";
process.env.DOTENV_CONFIG_PATH = "NUL";
process.env.AWS_ENDPOINT_URL_S3 = "https://objects.example.test";
process.env.AWS_REGION = "us-east-2";
process.env.AWS_ACCESS_KEY_ID = "test-access-key";
process.env.AWS_SECRET_ACCESS_KEY = "test-secret-key";

const [
    { uploadMyAvatar, deleteMyAvatar },
    { uploadUserAvatar, deleteUserAvatar },
    { uploadAvatarMultipart },
    { getObjectStorageClient, AVATAR_BUCKET },
    { PutObjectCommand, DeleteObjectCommand },
    { authenticate },
    { default: userRoutes },
    { default: pool }
] = await Promise.all([
    import("../../src/modules/users/user.controller.js"),
    import("../../src/modules/users/avatar.service.js"),
    import("../../src/modules/users/avatar-upload.js"),
    import("../../src/config/object-storage.js"),
    import("@aws-sdk/client-s3"),
    import("../../src/middleware/authenticate.js"),
    import("../../src/modules/users/user.routes.js"),
    import("../../src/config/database.js")
]);

const firebaseUid = "authenticated-firebase-subject";
const oldAvatarUrl = "https://objects.example.test/restaurant-public/user-avatars/11111111-1111-4111-8111-111111111111.jpg";

function response() {
    return {
        statusCode: 200,
        body: null,
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; }
    };
}

function profile(avatarUrl) {
    return {
        id: "database-user-id",
        firebase_uid: firebaseUid,
        email: "customer@example.test",
        full_name: "Test User",
        phone: null,
        avatar_url: avatarUrl,
        created_at: "created",
        updated_at: "updated"
    };
}

function mockStorage(t, handler) {
    return t.mock.method(getObjectStorageClient(), "send", handler);
}

function mockProfileUpdate(t, { uid = firebaseUid, previousAvatarUrl = null } = {}) {
    return t.mock.method(pool, "query", async (sql, params) => {
        if (sql.includes("SELECT EXISTS")) {
            assert.deepEqual(params, [previousAvatarUrl]);
            return { rows: [{ is_referenced: false }] };
        }
        assert.match(sql, /WITH existing AS MATERIALIZED/);
        assert.match(sql, /WHERE firebase_uid = \$1 FOR UPDATE/);
        assert.match(sql, /avatar_url = \$2/);
        assert.equal(params[0], uid);
        assert.match(params[1], /^https:\/\/objects\.example\.test\/restaurant-public\/user-avatars\/[0-9a-f-]{36}\.(?:jpg|png|webp)$/i);
        return { rows: [{ ...profile(params[1]), previous_avatar_url: previousAvatarUrl }] };
    });
}

function multipartBody({ fieldName = "avatar", filename = "untrusted.jpg", contentType = "text/plain", fileBuffer, fields = [] }) {
    const boundary = "avatar-test-boundary";
    const pieces = [];
    for (const [name, value] of fields) {
        pieces.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
    }
    if (fileBuffer) {
        pieces.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`));
        pieces.push(fileBuffer);
        pieces.push(Buffer.from("\r\n"));
    }
    pieces.push(Buffer.from(`--${boundary}--\r\n`));
    return { boundary, body: Buffer.concat(pieces) };
}

async function runMultipart(options) {
    const { boundary, body } = multipartBody(options);
    const app = express();
    app.post("/", uploadAvatarMultipart, (req, res) => res.json({
        continued: true,
        avatarFile: req.avatarFile
            ? {
                contentType: req.avatarFile.contentType,
                extension: req.avatarFile.extension,
                byteLength: req.avatarFile.buffer.length
            }
            : null
    }));
    const server = createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();

    try {
        return await new Promise((resolve, reject) => {
            const req = httpRequest({
                host: "127.0.0.1",
                port,
                method: "POST",
                path: "/",
                headers: {
                    "content-type": `multipart/form-data; boundary=${boundary}`,
                    "content-length": body.length
                }
            }, (res) => {
                const chunks = [];
                res.on("data", (chunk) => chunks.push(chunk));
                res.on("end", () => {
                    const responseBody = Buffer.concat(chunks).toString("utf8");
                    resolve({
                        statusCode: res.statusCode,
                        body: responseBody ? JSON.parse(responseBody) : null,
                        continued: res.statusCode === 200
                    });
                });
            });
            req.on("error", reject);
            req.end(body);
        });
    } finally {
        await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
}

async function validPng() {
    return sharp({
        create: {
            width: 2,
            height: 2,
            channels: 4,
            background: { r: 60, g: 120, b: 200, alpha: 1 }
        }
    }).png().toBuffer();
}

test("authenticated customer and Manager can upload only to their own profile", async (t) => {
    const image = await validPng();
    for (const role of ["customer", "manager"]) {
        await t.test(role, async (t) => {
            const query = mockProfileUpdate(t);
            const send = mockStorage(t, async (command) => {
                assert.ok(command instanceof PutObjectCommand);
                assert.equal(command.input.Bucket, AVATAR_BUCKET);
                assert.match(command.input.Key, /^user-avatars\/[0-9a-f-]{36}\.png$/i);
                assert.equal(command.input.ContentType, "image/png");
                assert.ok(Buffer.isBuffer(command.input.Body));
                return {};
            });
            const res = response();
            await uploadMyAvatar({
                user: { uid: firebaseUid, role },
                body: { user_id: "some-other-user" },
                avatarFile: { buffer: image, contentType: "image/png", extension: "png" }
            }, res, assert.fail);

            assert.equal(res.statusCode, 200);
            assert.match(res.body.user.avatar_url, /\/user-avatars\/[0-9a-f-]{36}\.png$/i);
            assert.deepEqual(query.mock.calls[0].arguments[1], [firebaseUid, res.body.user.avatar_url]);
            assert.equal(send.mock.callCount(), 1);
        });
    }
});

test("unauthenticated requests are rejected before reaching the avatar upload route", async () => {
    const routeIndex = userRoutes.stack.findIndex((layer) => layer.route?.path === "/me/avatar" && layer.route.methods.post);
    const deleteRouteIndex = userRoutes.stack.findIndex((layer) => layer.route?.path === "/me/avatar" && layer.route.methods.delete);
    const authIndex = userRoutes.stack.findIndex((layer) => layer.handle === authenticate);
    assert.ok(authIndex >= 0 && authIndex < routeIndex);
    assert.ok(authIndex < deleteRouteIndex);

    const res = response();
    let reachedNext = false;
    await authenticate({ headers: {} }, res, () => { reachedNext = true; });
    assert.equal(res.statusCode, 401);
    assert.equal(reachedNext, false);
});

test("missing avatar file returns HTTP 400", async () => {
    const res = response();
    await uploadMyAvatar({ user: { uid: firebaseUid } }, res, assert.fail);
    assert.equal(res.statusCode, 400);
    assert.match(res.body.message, /avatar file is required/i);
});

test("multipart parser enforces the avatar field and no additional form fields", async (t) => {
    const image = await validPng();
    const wrongField = await runMultipart({ fieldName: "photo", fileBuffer: image });
    assert.equal(wrongField.statusCode, 400);

    const forgedIdentity = await runMultipart({
        fileBuffer: image,
        fields: [["user_id", "another-user"]]
    });
    assert.equal(forgedIdentity.statusCode, 400);
});

test("actual image bytes are validated independently of filename and MIME header", async (t) => {
    const parsed = await runMultipart({
        filename: "not-an-image.txt",
        contentType: "text/plain",
        fileBuffer: await validPng()
    });
    assert.equal(parsed.continued, true);
    assert.equal(parsed.body.avatarFile.contentType, "image/png");
    assert.equal(parsed.body.avatarFile.extension, "png");
    assert.ok(parsed.body.avatarFile.byteLength > 0);
});

test("invalid image content returns HTTP 400", async () => {
    const parsed = await runMultipart({
        filename: "avatar.jpg",
        contentType: "image/jpeg",
        fileBuffer: Buffer.from("not actually an image")
    });
    assert.equal(parsed.continued, false);
    assert.equal(parsed.statusCode, 400);
});

test("unsupported image formats return HTTP 415", async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>');
    const parsed = await runMultipart({
        filename: "avatar.svg",
        contentType: "image/svg+xml",
        fileBuffer: svg
    });
    assert.equal(parsed.continued, false);
    assert.equal(parsed.statusCode, 415);
});

test("uploads exceeding 5 MB return HTTP 413", async () => {
    const parsed = await runMultipart({
        fileBuffer: Buffer.alloc(5 * 1024 * 1024 + 1)
    });
    assert.equal(parsed.continued, false);
    assert.equal(parsed.statusCode, 413);
});

test("failed object upload does not touch the existing profile avatar", async (t) => {
    const query = t.mock.method(pool, "query", async () => assert.fail("profile must not change after storage failure"));
    const send = mockStorage(t, async () => { throw new Error("storage unavailable"); });
    t.mock.method(console, "error", () => {});

    let forwardedError;
    await uploadMyAvatar({
        user: { uid: firebaseUid },
        avatarFile: { buffer: await validPng(), contentType: "image/png", extension: "png" }
    }, response(), (error) => { forwardedError = error; });

    assert.equal(forwardedError.status, 502);
    assert.equal(query.mock.callCount(), 0);
    assert.equal(send.mock.callCount(), 1);
});

test("avatar replacement removes the old object only after updating the profile", async (t) => {
    const operations = [];
    t.mock.method(pool, "query", async (sql, params) => {
        operations.push("database");
        if (sql.includes("SELECT EXISTS")) {
            assert.deepEqual(params, [oldAvatarUrl]);
            return { rows: [{ is_referenced: false }] };
        }
        assert.deepEqual(params.slice(0, 1), [firebaseUid]);
        return { rows: [{ ...profile(params[1]), previous_avatar_url: oldAvatarUrl }] };
    });
    const send = mockStorage(t, async (command) => {
        if (command instanceof PutObjectCommand) {
            operations.push("upload");
            return {};
        }
        assert.ok(command instanceof DeleteObjectCommand);
        operations.push("delete");
        return {};
    });

    const result = await uploadUserAvatar(firebaseUid, {
        buffer: await validPng(), contentType: "image/png", extension: "png"
    });
    assert.match(result.user.avatar_url, /\/user-avatars\/[0-9a-f-]{36}\.png$/i);
    assert.deepEqual(operations, ["upload", "database", "database", "delete"]);
    assert.equal(send.mock.callCount(), 2);
});

test("database failure after upload preserves the current avatar and avoids unsafe cleanup", async (t) => {
    let queryCount = 0;
    t.mock.method(pool, "query", async () => {
        queryCount += 1;
        throw new Error("database unavailable");
    });
    const send = mockStorage(t, async (command) => {
        assert.ok(command instanceof PutObjectCommand);
        return {};
    });
    t.mock.method(console, "error", () => {});

    await assert.rejects(uploadUserAvatar(firebaseUid, {
        buffer: await validPng(), contentType: "image/png", extension: "png"
    }), /database unavailable/);
    assert.equal(queryCount, 2);
    assert.equal(send.mock.callCount(), 1);
});

test("avatar deletion clears only the authenticated user's URL and deletes an unreferenced object", async (t) => {
    let updateSeen = false;
    const query = t.mock.method(pool, "query", async (sql, params) => {
        if (sql.includes("SELECT EXISTS")) {
            assert.deepEqual(params, [oldAvatarUrl]);
            return { rows: [{ is_referenced: false }] };
        }
        updateSeen = true;
        assert.match(sql, /SET avatar_url = NULL/);
        assert.match(sql, /WHERE firebase_uid = \$1 FOR UPDATE/);
        assert.deepEqual(params, [firebaseUid]);
        return { rows: [{ ...profile(null), previous_avatar_url: oldAvatarUrl }] };
    });
    const send = mockStorage(t, async (command) => {
        assert.ok(command instanceof DeleteObjectCommand);
        assert.equal(command.input.Bucket, AVATAR_BUCKET);
        assert.equal(command.input.Key, "user-avatars/11111111-1111-4111-8111-111111111111.jpg");
        return {};
    });

    const result = await deleteUserAvatar(firebaseUid);
    assert.equal(updateSeen, true);
    assert.equal(result.user.avatar_url, null);
    assert.equal(result.cleanupWarning, false);
    assert.equal(query.mock.callCount(), 2);
    assert.equal(send.mock.callCount(), 1);
});

test("shared avatar objects are not deleted while another user references the URL", async (t) => {
    const query = t.mock.method(pool, "query", async (sql, params) => {
        if (sql.includes("SELECT EXISTS")) {
            assert.deepEqual(params, [oldAvatarUrl]);
            return { rows: [{ is_referenced: true }] };
        }
        return { rows: [{ ...profile(null), previous_avatar_url: oldAvatarUrl }] };
    });
    const send = mockStorage(t, async () => assert.fail("shared object must not be deleted"));

    const result = await deleteUserAvatar(firebaseUid);
    assert.equal(result.user.avatar_url, null);
    assert.equal(result.cleanupWarning, false);
    assert.equal(query.mock.callCount(), 2);
    assert.equal(send.mock.callCount(), 0);
});

test("storage cleanup failures are surfaced without undoing a successful profile deletion", async (t) => {
    t.mock.method(pool, "query", async (sql) => sql.includes("SELECT EXISTS")
        ? { rows: [{ is_referenced: false }] }
        : { rows: [{ ...profile(null), previous_avatar_url: oldAvatarUrl }] });
    mockStorage(t, async (command) => {
        assert.ok(command instanceof DeleteObjectCommand);
        throw new Error("storage unavailable");
    });
    t.mock.method(console, "error", () => {});

    const result = await deleteUserAvatar(firebaseUid);
    assert.equal(result.user.avatar_url, null);
    assert.equal(result.cleanupWarning, true);

    const res = response();
    await deleteMyAvatar({ user: { uid: firebaseUid } }, res, assert.fail);
    assert.equal(res.statusCode, 200);
});

test("deleting an avatar for a missing profile returns null without deleting an object", async (t) => {
    const query = t.mock.method(pool, "query", async (sql) => {
        assert.doesNotMatch(sql, /SELECT EXISTS/);
        return { rows: [] };
    });
    const send = mockStorage(t, async () => assert.fail("no object should be deleted"));
    const result = await deleteUserAvatar(firebaseUid);
    assert.equal(result, null);
    assert.equal(query.mock.callCount(), 1);
    assert.equal(send.mock.callCount(), 0);
});

test("missing database profile returns null without touching another user", async (t) => {
    const query = t.mock.method(pool, "query", async (sql, params) => {
        if (sql.includes("SELECT EXISTS")) {
            assert.match(params[0], /^https:\/\/objects\.example\.test\/restaurant-public\/user-avatars\/[0-9a-f-]{36}\.png$/i);
            return { rows: [{ is_referenced: false }] };
        }
        assert.equal(params[0], firebaseUid);
        assert.match(params[1], /^https:\/\/objects\.example\.test\/restaurant-public\/user-avatars\/[0-9a-f-]{36}\.png$/i);
        return { rows: [] };
    });
    const send = mockStorage(t, async (command) => {
        assert.ok(command instanceof PutObjectCommand || command instanceof DeleteObjectCommand);
        return {};
    });

    const result = await uploadUserAvatar(firebaseUid, {
        buffer: await validPng(), contentType: "image/png", extension: "png"
    });
    assert.equal(result, null);
    assert.equal(query.mock.callCount(), 2);
    assert.equal(send.mock.callCount(), 2);
});
