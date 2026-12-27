/**
 * Lightweight sliding-window rate limiter middleware.
 * Protects sensitive endpoints (AI chat, public avatar upload, auth, payments)
 * against abuse and quota exhaustion.
 */
export function createRateLimiter({
  windowMs = 60 * 1000,
  max = 30,
  message = "Too many requests. Please slow down and try again shortly.",
  keyGenerator,
} = {}) {
  const hits = new Map();
  let lastCleanup = Date.now();

  return (req, res, next) => {
    const now = Date.now();

    // Periodically purge expired buckets to prevent unbounded memory growth
    if (now - lastCleanup > windowMs * 2) {
      for (const [k, entry] of hits.entries()) {
        if (now > entry.resetAt) hits.delete(k);
      }
      lastCleanup = now;
    }

    const key = keyGenerator
      ? keyGenerator(req)
      : req.user?.id || req.ip || req.socket?.remoteAddress || "unknown";

    let entry = hits.get(key);
    if (!entry || now > entry.resetAt) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }

    entry.count += 1;

    res.setHeader("X-RateLimit-Limit", String(max));
    res.setHeader("X-RateLimit-Remaining", String(Math.max(0, max - entry.count)));

    if (entry.count > max) {
      const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.setHeader("Retry-After", String(retryAfterSec));
      return res.status(429).json({
        success: false,
        message,
      });
    }

    next();
  };
}
