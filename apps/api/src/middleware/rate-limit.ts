/**
 * rate-limit.ts — Application-layer rate limiting.
 *
 * Strategy (Issue #226):
 *   - Authenticated requests  → keyed by JWT `sub` (user ID).
 *     Each user gets their own independent bucket regardless of IP.
 *   - Anonymous requests       → keyed by IP, but with a much higher limit
 *     so mobile carriers / corporate NAT are not punished.
 *   - nginx acts as a coarse anti-abuse fence (200 req/s / 500 burst per IP).
 *     These application-layer limits are the fine-grained enforcement.
 *
 * Metrics: every 429 response increments a labelled counter so alerts can
 * fire when the rate spikes.
 *
 * Closes #226
 */

import type { Request, Response } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { RedisStore, type RedisReply } from "rate-limit-redis";
import type { Redis } from "ioredis";
import { redis } from "../lib/redis";
import { logger } from "../lib/logger";
import { config } from "../lib/config";
import { normalizeClientIp } from "../lib/ip";
import { metrics } from "../lib/metrics";

// ── Metrics ───────────────────────────────────────────────────────────────────

/** Increment a labelled 429 counter so dashboards / alerts can track spikes. */
function record429(limiterName: string, key: string): void {
  metrics.inc("rate_limit.exceeded_total", { limiter: limiterName });
  logger.warn("Rate limit exceeded", {
    limiter: limiterName,
    key,
    metric: "rate_limit.exceeded",
  });
}

// ── Key derivation ────────────────────────────────────────────────────────────

export { normalizeClientIp };

/**
 * Returns the JWT `sub` for authenticated requests, or the client IP for
 * anonymous ones.  Prefixed so the two namespaces never collide in Redis.
 */
function userAwareKey(req: Request): string {
  if (req.user?.sub) {
    return `user:${req.user.sub}`;
  }
  return `ip:${ipKeyGenerator(req.ip)}`;
}

function ipKey(req: Request): string {
  return `ip:${ipKeyGenerator(req.ip)}`;
}

// ── Redis store ───────────────────────────────────────────────────────────────

/**
 * The subset of the ioredis client the rate-limit store needs. ioredis 5
 * exposes the generic `call(command, ...args)` method, which is exactly the
 * `(...args: string[]) => Promise<reply>` shape rate-limit-redis expects.
 * (ioredis's own `sendCommand` takes a `Command` object, not string args, so
 * it is not a usable fallback.)
 */
export type RateLimitRedisClient = Pick<Redis, "call">;

export function makeRedisStore(client: RateLimitRedisClient = redis) {
  return new RedisStore({
    sendCommand: async (command: string, ...args: string[]) => {
      try {
        return (await client.call(command, ...args)) as RedisReply;
      } catch (err) {
        logger.warn("Rate-limit: Redis store error; failing open", {
          error: (err as Error).message,
        });
        throw err;
      }
    },
  });
}

const redisStore = config.NODE_ENV === "test" ? undefined : makeRedisStore();

// ── Limiters ──────────────────────────────────────────────────────────────────

import { getConfig } from "../db/queries/config";

let cachedRateLimit = 200;
let lastRateLimitFetch = 0;
const RATE_LIMIT_CACHE_TTL = 10000; // 10 seconds

/** Force the next rate-limit check to re-fetch rate_limit_requests_per_minute from config. */
export function resetRateLimitCache(): void {
  lastRateLimitFetch = 0;
}

async function getApiRateLimit(): Promise<number> {
  const now = Date.now();
  if (now - lastRateLimitFetch > RATE_LIMIT_CACHE_TTL) {
    try {
      const configObj = await getConfig("rate_limit_requests_per_minute");
      if (configObj && typeof configObj.limit === "number") {
        cachedRateLimit = configObj.limit;
      }
    } catch (err) {
      logger.warn("Failed to fetch rate_limit_requests_per_minute", {
        error: (err as Error).message,
      });
    }
    lastRateLimitFetch = now;
  }
  return cachedRateLimit;
}

/**
 * General API rate limit.
 *   - Authenticated users: dynamic req / 15 min per user ID
 *   - Anonymous (IP):      dynamic req / 15 min per IP
 *     (higher than before to avoid punishing shared IPs)
 */
export const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: async () => await getApiRateLimit(),
  standardHeaders: "draft-7",
  legacyHeaders: false,
  keyGenerator: userAwareKey,
  passOnStoreError: true,
  store: redisStore,
  handler: (req, res) => {
    record429("apiLimiter", userAwareKey(req));
    res.status(429).json({ error: "Too many requests, please try again later" });
  },
});

/**
 * Auth endpoints: always keyed by IP (pre-authentication).
 * Kept intentionally tight — 10 req / 15 min.
 */
export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  keyGenerator: ipKey,
  passOnStoreError: true,
  store: redisStore,
  handler: (req, res) => {
    record429("authLimiter", normalizeClientIp(req.ip));
    res.status(429).json({ error: "Too many login attempts, please try again later" });
  },
});

/**
 * Challenge start: 5 req / hour per user/IP.
 * Prevents automated challenge farming.
 */
export const challengeStartLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  keyGenerator: userAwareKey,
  passOnStoreError: true,
  store: redisStore,
  handler: (req, res) => {
    record429("challengeStartLimiter", userAwareKey(req));
    res.status(429).json({ error: "Too many challenge attempts" });
  },
});

/** User reports are deliberately much tighter than normal API traffic. */
export const reportLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  keyGenerator: userAwareKey,
  passOnStoreError: true,
  store: redisStore,
  handler: (req, res) => {
    record429("reportLimiter", userAwareKey(req));
    res.status(429).json({ error: "Too many reports, please try again later" });
  },
});

/**
 * Upload presign: 20 req / hour per user/IP.
 */
export const uploadLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 20,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  keyGenerator: userAwareKey,
  passOnStoreError: true,
  store: redisStore,
  handler: (req, res) => {
    record429("uploadLimiter", userAwareKey(req));
    res.status(429).json({ error: "Too many upload requests" });
  },
});

/**
 * Webhook endpoints: 1000 req / hour (internal-to-internal).
 * Always uses Redis — webhooks are never anonymous.
 */
export const webhookLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 1000,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  keyGenerator: ipKey,
  store: redisStore,
});

/**
 * OTP phone limiter: 3 req / 15 min per phone number.
 */
export const phoneRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 3,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  passOnStoreError: true,
  store: redisStore,
  keyGenerator: (req) => {
    const raw = typeof req.body?.phone === "string" ? req.body.phone.replace(/\D/g, "") : "";
    return raw ? `phone:${raw}` : userAwareKey(req);
  },
  handler: (req, res, next, options) => {
    const raw = typeof req.body?.phone === "string" ? req.body.phone.replace(/\D/g, "") : "";
    const key = raw ? `phone:${raw}` : userAwareKey(req);
    logger.warn("Rate limit exceeded", {
      limiter: "phoneRateLimit",
      key,
      metric: "rate_limit.exceeded",
    });
    res.setHeader("Retry-After", Math.ceil(options.windowMs / 1000));
    res.status(429).json({ error: "Too many verification attempts, please try again later" });
  },
});

/**
 * Webhook rotation endpoints: 10 req / hour per admin user.
 * Prevents abuse of secret rotation.
 */
export const webhookRotationLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  keyGenerator: userAwareKey,
  passOnStoreError: true,
  store: redisStore,
  handler: (req, res) => {
    record429("webhookRotationLimiter", userAwareKey(req));
    res.status(429).json({ error: "Too many webhook rotation requests" });
  },
});

/**
 * Waitlist signup: 5 req / hour per IP (#470).
 * Public endpoint — keyed by IP to prevent bulk scraping.
 */
export const waitlistLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  keyGenerator: ipKey,
  passOnStoreError: true,
  store: redisStore,
  handler: (req, res) => {
    record429("waitlistLimiter", normalizeClientIp(req.ip));
    res.status(429).json({ error: "Too many signup attempts, please try again later" });
  },
});

/**
 * Question preview (issue #467): 10 req / hour per brand.
 * Keyed by the :id route param (not the caller) so the cap applies per-brand
 * regardless of which owner/admin account is making the request, preventing
 * AI generation cost abuse via a single brand.
 */
export const questionPreviewLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  keyGenerator: (req) => `brand:${req.params.id}`,
  passOnStoreError: true,
  store: redisStore,
  handler: (req, res) => {
    record429("questionPreviewLimiter", `brand:${req.params.id}`);
    res.status(429).json({ error: "Too many question preview requests for this brand" });
  },
});

/**
 * Personal API key rate limit: 120 req / minute per API key.
 * Independent of user session rate limits (#1027).
 */
export const personalApiKeyLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  keyGenerator: (req) =>
    req.user?.apiKeyId ? `apikey:${req.user.apiKeyId}` : `apikey:${ipKey(req)}`,
  passOnStoreError: true,
  store: redisStore,
  handler: (req, res) => {
    const key = req.user?.apiKeyId
      ? `apikey:${req.user.apiKeyId}`
      : `apikey:${normalizeClientIp(req.ip)}`;
    record429("personalApiKeyLimiter", key);
    res.status(429).json({ error: "API key rate limit exceeded", code: "RATE_LIMIT_EXCEEDED" });
  },
});
