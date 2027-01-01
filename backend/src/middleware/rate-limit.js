const windows = new Map();
let nextLimiterId = 1;
let lastSweepAt = 0;

export function createRateLimiter({ limit, windowMs, message = "Too many requests. Please try again later." }) {
    const limiterId = nextLimiterId++;
    return (req, res, next) => {
        const now = Date.now();
        if (now - lastSweepAt > 60_000) {
            for (const [key, value] of windows) if (now >= value.resetAt) windows.delete(key);
            lastSweepAt = now;
        }
        const key = `${limiterId}:${req.ip || req.socket?.remoteAddress || "unknown"}`;
        let entry = windows.get(key);
        if (!entry || now >= entry.resetAt) {
            entry = { count: 0, resetAt: now + windowMs };
            windows.set(key, entry);
        }
        entry.count += 1;
        res.set("RateLimit-Limit", String(limit));
        res.set("RateLimit-Remaining", String(Math.max(0, limit - entry.count)));
        res.set("RateLimit-Reset", String(Math.ceil((entry.resetAt - now) / 1000)));
        if (entry.count > limit) {
            res.set("Retry-After", String(Math.ceil((entry.resetAt - now) / 1000)));
            return res.status(429).json({ success: false, message });
        }
        return next();
    };
}

export const generalApiLimiter = createRateLimiter({ limit: 600, windowMs: 15 * 60 * 1000 });
export const authApiLimiter = createRateLimiter({ limit: 12, windowMs: 15 * 60 * 1000, message: "Too many authentication attempts. Please try again later." });
export const passwordSetupLimiter = createRateLimiter({ limit: 8, windowMs: 15 * 60 * 1000, message: "Too many password setup attempts. Please try again later." });
