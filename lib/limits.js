// In-process rate limits and daily quotas.
//
// State lives in this process only: correct for the single Render instance
// Conver runs on today, and it resets on restart. Running more than one
// instance needs a shared store (Redis, or a Supabase table) behind the same
// interface; see docs/SECURITY.md.

const { bucketFor } = require('./clientIp');

// Sliding window: at most `max` hits per `windowMs` per key.
function createWindowLimiter({ windowMs, max }) {
  const hits = new Map();
  const sweep = setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [key, times] of hits) {
      const fresh = times.filter(t => t > cutoff);
      if (fresh.length) hits.set(key, fresh); else hits.delete(key);
    }
  }, Math.min(windowMs, 60_000));
  sweep.unref();
  return {
    // Returns 0 when allowed, otherwise seconds until the next slot frees.
    take(key, now = Date.now()) {
      const times = (hits.get(key) || []).filter(t => t > now - windowMs);
      if (times.length >= max) {
        hits.set(key, times);
        return Math.max(1, Math.ceil((times[0] + windowMs - now) / 1000));
      }
      times.push(now);
      hits.set(key, times);
      return 0;
    },
    size: () => hits.size,
  };
}

// Fixed UTC-day counters.
function createDailyQuota({ max }) {
  let day = utcDay();
  let counts = new Map();
  const roll = () => { const d = utcDay(); if (d !== day) { day = d; counts = new Map(); } };
  return {
    take(key, n = 1) {
      roll();
      const used = counts.get(key) || 0;
      if (used + n > max) return false;
      counts.set(key, used + n);
      return true;
    },
    used(key) { roll(); return counts.get(key) || 0; },
    remaining(key) { roll(); return Math.max(0, max - (counts.get(key) || 0)); },
  };
}
function utcDay(d = new Date()) { return d.toISOString().slice(0, 10); }
function secondsToUtcMidnight(now = new Date()) {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.ceil((next - now.getTime()) / 1000);
}

// Express middleware around a window limiter. keyFn defaults to the client
// IP bucket; account routes can key on the user id instead.
function limitMiddleware(limiter, clientIp, { scope, message, keyFn } = {}) {
  return (req, res, next) => {
    const key = `${scope}:${keyFn ? keyFn(req) : bucketFor(clientIp(req))}`;
    const wait = limiter.take(key);
    if (!wait) return next();
    res.setHeader('Retry-After', String(wait));
    req.log?.warn('rate_limited', { scope });
    return res.status(429).json({ error: message || 'You are going a little fast. Please wait a moment and try again.', code: 'rate_limited' });
  };
}

module.exports = { createWindowLimiter, createDailyQuota, limitMiddleware, utcDay, secondsToUtcMidnight };
