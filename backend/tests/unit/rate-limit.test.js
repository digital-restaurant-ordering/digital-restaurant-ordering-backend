import test from "node:test";
import assert from "node:assert/strict";
import { createRateLimiter } from "../../src/middleware/rate-limit.js";

function response() {
    return { statusCode: 200, headers: {}, body: null,
        set(name, value) { this.headers[name] = value; return this; },
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; } };
}

test("rate limiter returns consistent 429 after the configured per-IP allowance", () => {
    const limiter = createRateLimiter({ limit: 2, windowMs: 60_000 });
    for (let count = 0; count < 2; count += 1) {
        const res = response(); let nextCalled = false;
        limiter({ ip: "192.0.2.44", headers: { "x-forwarded-for": "spoofed" } }, res, () => { nextCalled = true; });
        assert.equal(nextCalled, true);
    }
    const res = response(); let nextCalled = false;
    limiter({ ip: "192.0.2.44", headers: { "x-forwarded-for": "different-spoofed" } }, res, () => { nextCalled = true; });
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 429);
    assert.equal(res.body.success, false);
    assert.equal(res.headers["RateLimit-Limit"], "2");
});

test("rate limits use the trusted req.ip value as the client key", () => {
    const limiter = createRateLimiter({ limit: 1, windowMs: 60_000 });
    for (const ip of ["192.0.2.45", "192.0.2.46"]) {
        const res = response(); let nextCalled = false;
        limiter({ ip }, res, () => { nextCalled = true; });
        assert.equal(nextCalled, true);
    }
});
