import { Router } from "express";
import { z } from "zod";
import crypto from "crypto";
import {
  findUserById,
  findUserByPhoneHash,
  markPhoneVerified,
  updateUserWallet,
  updateUserProfile,
  getUserPublicProfileByUsername,
  searchUsersByUsername,
  markOnboardingCompleted,
  updateUserPreferences,
  setUserVanitySlug,
} from "../db/queries/users";
import { getReferralStats, ensureUserReferralCode } from "../services/referrals";
import { stroopsToUsdc } from "../lib/usdc";
import { getStreak, repairStreak, getUserActivity, getStreakDetail } from "../services/streaks";
import { removePushSubscription } from "../services/push";
import { getWebPushPublicKey, isSafePushEndpoint, isWebPushConfigured } from "../lib/web-push";
import { query } from "../db";
import {
  sendVerificationCode,
  hashPhoneNumber,
  normalizePhoneNumber,
  verifyOtpWithBruteForceProtection,
} from "../services/phone";
import { authenticate, optionalAuth } from "../middleware/authenticate";
import { requireActiveUser } from "../middleware/require-active-user";
import { createError, type ApiError } from "../middleware/error";
import { redis } from "../lib/redis";
import { apiLimiter, phoneRateLimit, reportLimiter } from "../middleware/rate-limit";
import { getBadgesForUser } from "../services/badges";
import { config } from "../lib/config";
import { getSessionHistory, type HistoryStatusFilter } from "../db/queries/sessions";
import { CursorQuerySchema } from "../db/pagination";
import { signAccessToken } from "../lib/tokens";
import { tokenRevocationKey, tokenTtlSeconds } from "../middleware/authenticate";
import { logger } from "../lib/logger";
import { handleUpdatePinnedBadges } from "./badges";
import multer from "multer";
import { ALLOWED_UPLOAD_TYPES, ALLOWED_CONTENT_TYPES, detectMime } from "./upload";
import {
  BUCKETS,
  getPublicUrl,
  uploadObject,
  deleteObject,
  optimizeBuffer,
} from "@brandblitz/storage";

const router: Router = Router();

async function loadStreakOrNull<T>(
  context: string,
  userId: string,
  load: () => Promise<T>
): Promise<T | null> {
  try {
    return await load();
  } catch (err) {
    if (err instanceof Error && err.message === "User not found") {
      return null;
    }
    logger.error(`Failed to load streak (${context})`, {
      userId,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

const UserReportSchema = z
  .object({
    reason: z.enum(["harassment", "spam", "impersonation", "other"]),
    details: z.string().trim().max(1000).optional(),
  })
  .strict();

router.post("/:id/report", authenticate, reportLimiter, async (req, res) => {
  const body = UserReportSchema.parse(req.body);
  if (req.params.id === req.user!.sub) throw createError("You cannot report yourself", 400);
  const reported = await findUserById(req.params.id);
  if (!reported) throw createError("User not found", 404);
  await query(
    `INSERT INTO user_reports (reporter_id, reported_id, reason, details)
     VALUES ($1, $2, $3, $4)`,
    [req.user!.sub, req.params.id, body.reason, body.details ?? null]
  );
  res.status(201).json({ reported: true });
});

router.post("/:id/block", authenticate, async (req, res) => {
  if (req.params.id === req.user!.sub) throw createError("You cannot block yourself", 400);
  const reported = await findUserById(req.params.id);
  if (!reported) throw createError("User not found", 404);
  await query(
    `INSERT INTO user_blocks (blocker_id, blocked_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
    [req.user!.sub, req.params.id]
  );
  res.status(201).json({ blocked: true });
});

/**
 * GET /users/me
 * Full profile of the authenticated user.
 */
router.get("/me", authenticate, async (req, res) => {
  const user = await findUserById(req.user!.sub);
  if (!user) throw createError("User not found", 404);

  const safeUser = {
    id: user.id,
    email: user.email,
    display_name: user.display_name,
    username: user.username,
    referral_code: user.referral_code,
    vanity_slug: user.vanity_slug,
    timezone: user.timezone,
    accessibility_mode: user.accessibility_mode,
    avatar_url: user.avatar_url,
    stellar_address: user.stellar_address,
    embedded_wallet_address: user.embedded_wallet_address,
    phone_verified: user.phone_verified,
    age_verified: user.age_verified,
    kyc_complete: user.kyc_complete,
    state_code: user.state_code,
    streak: user.streak,
    last_play_day: user.last_play_day,
    streak_repairs_this_month: user.streak_repairs_this_month,
    streak_repair_available: user.streak_repair_available,
    onboarding_completed: user.onboarding_completed,
    pinned_badges: (user as any).pinned_badges ?? [],
    pinnedBadges: (user as any).pinned_badges ?? [],
    created_at: user.created_at,
    updated_at: user.updated_at,
  };

  res.json({ user: safeUser });
});

const avatarUpload = multer({
  limits: {
    fileSize: ALLOWED_UPLOAD_TYPES["user-avatar"].maxMb * 1024 * 1024 + 1024,
  },
  storage: multer.memoryStorage(),
}).fields([
  { name: "avatar", maxCount: 1 },
  { name: "file", maxCount: 1 },
]);

function avatarUploadMiddleware(req: any, res: any, next: any) {
  avatarUpload(req, res, (err: any) => {
    if (err) {
      if (err.code === "LIMIT_FILE_SIZE") {
        return res.status(413).json({
          error: `File exceeds maximum allowed size of ${ALLOWED_UPLOAD_TYPES["user-avatar"].maxMb}MB`,
          code: "FILE_TOO_LARGE",
        });
      }
      return next(err);
    }
    next();
  });
}

/**
 * POST /users/me/avatar
 * Upload and update the authenticated user's custom avatar (#1018).
 * Reuses the existing upload pipeline in upload.ts and its validation.
 * Deletes old avatar from storage ONLY after the new one is stored and user record updated.
 */
router.post("/me/avatar", authenticate, avatarUploadMiddleware, async (req, res) => {
  const file = (req.files as any)?.avatar?.[0] || (req.files as any)?.file?.[0] || req.file;

  if (file) {
    const maxBytes = ALLOWED_UPLOAD_TYPES["user-avatar"].maxMb * 1024 * 1024;
    if (file.size > maxBytes || file.buffer.length > maxBytes) {
      throw createError(
        `File exceeds maximum allowed size of ${ALLOWED_UPLOAD_TYPES["user-avatar"].maxMb}MB`,
        413,
        "FILE_TOO_LARGE"
      );
    }

    const detectedMime = detectMime(file.buffer);
    if (!detectedMime || !ALLOWED_CONTENT_TYPES.includes(detectedMime)) {
      throw createError(
        "File content does not match allowed content types (image/png, image/jpeg, image/webp)",
        415,
        "UNSUPPORTED_MEDIA_TYPE"
      );
    }

    if (file.mimetype && !(ALLOWED_CONTENT_TYPES as readonly string[]).includes(file.mimetype)) {
      throw createError("Declared content type is not allowed", 400, "INVALID_CONTENT_TYPE");
    }

    // Never build storage keys from client-supplied filenames
    const key = `avatars/${crypto.randomUUID()}.webp`;

    const { webpBuffer } = await optimizeBuffer(file.buffer, "user-avatar", detectedMime);

    await uploadObject({
      bucket: BUCKETS.BRAND_ASSETS,
      key,
      body: webpBuffer,
      contentType: "image/webp",
      immutable: true,
    });

    const newAvatarUrl = getPublicUrl(BUCKETS.BRAND_ASSETS, key);

    const user = await findUserById(req.user!.sub);
    const oldAvatarUrl = user?.avatar_url;

    await query("UPDATE users SET avatar_url = $1, updated_at = NOW() WHERE id = $2", [
      newAvatarUrl,
      req.user!.sub,
    ]);

    // Cleanup old avatar from storage only after successful DB update
    if (oldAvatarUrl) {
      const match = oldAvatarUrl.match(/avatars\/[a-zA-Z0-9_\-\.]+/);
      if (match) {
        try {
          await deleteObject(BUCKETS.BRAND_ASSETS, match[0]);
        } catch (cleanupErr) {
          logger.warn("Failed to delete replaced avatar from storage", {
            oldKey: match[0],
            userId: req.user!.sub,
            error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
          });
        }
      }
    }

    res.status(200).json({ avatarUrl: newAvatarUrl, publicUrl: newAvatarUrl });
    return;
  }

  // Also support JSON body with presigned key
  if (req.body?.key) {
    const { key: uploadKey } = z.object({ key: z.string().min(1) }).parse(req.body);
    if (!uploadKey.startsWith("avatars/")) {
      throw createError("Invalid avatar key prefix", 400);
    }

    const { optimizeImage } = await import("@brandblitz/storage");
    const optimizedKey = await optimizeImage(uploadKey, "user-avatar");
    const newAvatarUrl = getPublicUrl(BUCKETS.BRAND_ASSETS, optimizedKey);

    const user = await findUserById(req.user!.sub);
    const oldAvatarUrl = user?.avatar_url;

    await query("UPDATE users SET avatar_url = $1, updated_at = NOW() WHERE id = $2", [
      newAvatarUrl,
      req.user!.sub,
    ]);

    if (oldAvatarUrl) {
      const match = oldAvatarUrl.match(/avatars\/[a-zA-Z0-9_\-\.]+/);
      if (match && match[0] !== optimizedKey) {
        try {
          await deleteObject(BUCKETS.BRAND_ASSETS, match[0]);
        } catch (cleanupErr) {
          logger.warn("Failed to delete replaced avatar from storage", {
            oldKey: match[0],
            userId: req.user!.sub,
            error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
          });
        }
      }
    }

    res.status(200).json({ avatarUrl: newAvatarUrl, publicUrl: newAvatarUrl });
    return;
  }

  throw createError("No avatar file provided", 400);
});

/**
 * PATCH /users/me/pinned-badges
 * Pin up to 3 earned badges to public profile (#1001).
 */
router.patch("/me/pinned-badges", authenticate, handleUpdatePinnedBadges);

/**
 * GET /users/me/api-keys
 * List personal API keys for the authenticated user. Never exposes secret key hash.
 * Closes #1027
 */
router.get("/me/api-keys", authenticate, async (req, res) => {
  const result = await query<{
    id: string;
    name: string;
    key_prefix: string;
    scopes: string[];
    created_at: string;
    last_used_at: string | null;
    revoked_at: string | null;
  }>(
    `SELECT id, name, key_prefix, scopes, created_at, last_used_at, revoked_at
     FROM api_keys
     WHERE user_id = $1
     ORDER BY created_at DESC`,
    [req.user!.sub]
  );

  res.json({
    keys: result.rows.map((k) => ({
      id: k.id,
      name: k.name,
      keyPrefix: k.key_prefix,
      scopes: k.scopes,
      createdAt: k.created_at,
      lastUsedAt: k.last_used_at,
      revokedAt: k.revoked_at,
      isActive: k.revoked_at === null,
    })),
  });
});

const CreateApiKeySchema = z.object({
  name: z.string().trim().min(1, "Key name is required").max(100),
});

/**
 * POST /users/me/api-keys
 * Generate a new personal API key. Returned once in full plaintext.
 * Closes #1027
 */
router.post("/me/api-keys", authenticate, async (req, res) => {
  const { name } = CreateApiKeySchema.parse(req.body);
  const randomHex = crypto.randomBytes(24).toString("hex");
  const fullKey = `bb_live_${randomHex}`;
  const keyPrefix = fullKey.slice(0, 14);
  const keyHash = crypto.createHash("sha256").update(fullKey).digest("hex");

  const result = await query<{
    id: string;
    name: string;
    key_prefix: string;
    scopes: string[];
    created_at: string;
  }>(
    `INSERT INTO api_keys (user_id, name, key_prefix, key_hash, scopes)
     VALUES ($1, $2, $3, $4, ARRAY['read:stats']::TEXT[])
     RETURNING id, name, key_prefix, scopes, created_at`,
    [req.user!.sub, name, keyPrefix, keyHash]
  );

  const row = result.rows[0];

  res.status(201).json({
    id: row.id,
    name: row.name,
    key: fullKey,
    keyPrefix: row.key_prefix,
    scopes: row.scopes,
    createdAt: row.created_at,
  });
});

/**
 * DELETE /users/me/api-keys/:id
 * Revoke a personal API key.
 * Closes #1027
 */
router.delete("/me/api-keys/:id", authenticate, async (req, res) => {
  const { id } = z.object({ id: z.string().uuid() }).parse(req.params);

  const result = await query<{ key_hash: string }>(
    `UPDATE api_keys
     SET revoked_at = NOW()
     WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL
     RETURNING key_hash`,
    [id, req.user!.sub]
  );

  if (result.rows.length === 0) {
    throw createError("API key not found or already revoked", 404);
  }

  const hash = result.rows[0].key_hash;
  await redis.del(`apikey:hash:${hash}`).catch(() => null);

  res.json({ success: true, message: "API key revoked" });
});

/**
 * PATCH /users/me/reminder-preferences
 * Update challenge reminder lead-time preferences.
 * Closes #1025
 */
router.patch("/me/reminder-preferences", authenticate, async (req, res) => {
  const schema = z.object({
    defaultLeadTimeMinutes: z.number().int().min(1).max(10080),
  });
  const { defaultLeadTimeMinutes } = schema.parse(req.body);

  await redis
    .set(
      `user:pref:reminder_lead_time:${req.user!.sub}`,
      defaultLeadTimeMinutes.toString(),
      "EX",
      365 * 86400
    )
    .catch(() => null);

  res.json({
    success: true,
    defaultLeadTimeMinutes,
  });
});

/**
 * POST /users/me/onboarding/complete
 * Marks the first-run challenge tutorial as completed/dismissed for this
 * user (issue #1040). Idempotent — safe to call on every dismissal path.
 */
router.post("/me/onboarding/complete", authenticate, async (req, res) => {
  const completed = await markOnboardingCompleted(req.user!.sub);
  res.json({ success: true, onboardingCompleted: completed });
});

router.patch("/me/preferences", authenticate, async (req, res) => {
  const parsed = z
    .object({
      timezone: z.string().trim().min(1).max(100).optional(),
      accessibilityMode: z.boolean().optional(),
    })
    .strict()
    .safeParse(req.body);
  if (!parsed.success || (!parsed.data.timezone && parsed.data.accessibilityMode === undefined)) {
    throw createError("Invalid preferences", 400, "INVALID_PREFERENCES");
  }

  if (parsed.data.timezone) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: parsed.data.timezone }).format();
    } catch {
      throw createError("Invalid IANA timezone", 400, "INVALID_TIMEZONE");
    }
  }

  await updateUserPreferences(req.user!.sub, parsed.data);
  res.json({ success: true });
});

router.get("/me/streak", authenticate, async (req, res) => {
  const streak = await loadStreakOrNull("GET /users/me/streak", req.user!.sub, () =>
    getStreakDetail(req.user!.sub)
  );
  if (!streak) throw createError("User not found", 404);

  res.json(streak);
});

const HistoryQuerySchema = CursorQuerySchema.extend({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(["completed", "disqualified", "all"]).default("completed"),
  include_rounds: z
    .string()
    .transform((v) => v === "true" || v === "1")
    .optional()
    .default("false")
    .transform((v) => (typeof v === "string" ? v === "true" || v === "1" : v)),
});

/**
 * GET /users/me/history
 * Paginated session history for the authenticated user.
 *
 * Query params:
 *   status         — completed (default) | disqualified | all
 *   include_rounds — true | false (default) — appends per-round breakdown
 *   limit          — 1–100 (default 20)
 *   cursor         — opaque continuation token
 *
 * Sessions still in-progress (warmup/active/abandoned) are excluded unless
 * status=all is explicitly requested.
 *
 * Each item includes: session_id, challenge_id, challenge_title, started_at,
 * completed_at, total_score, outcome (won|lost|disqualified|in_progress),
 * payout_amount_usdc.
 */
router.get("/me/history", authenticate, async (req, res) => {
  const parsed = HistoryQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    throw createError("Invalid query parameters", 400, "INVALID_QUERY");
  }

  const { status, cursor, limit, include_rounds } = parsed.data;

  const { items, nextCursor } = await getSessionHistory(req.user!.sub, {
    status: status as HistoryStatusFilter,
    cursor,
    limit,
    includeRounds: include_rounds,
  });

  res.json({ items, nextCursor });
});

const UserSearchQuerySchema = z.object({
  q: z.string().min(2),
  page: z.coerce.number().int().min(1).default(1),
});

const USER_SEARCH_PAGE_SIZE = 20;

/**
 * GET /users/search
 * Case-insensitive prefix search against username. Authenticated to prevent
 * unauthenticated enumeration. Returns only public-safe fields.
 */
router.get("/search", authenticate, async (req, res) => {
  const parsed = UserSearchQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    throw createError("Query parameter 'q' must be at least 2 characters", 400, "INVALID_QUERY");
  }

  const { q, page } = parsed.data;
  const users = await searchUsersByUsername(q, page, USER_SEARCH_PAGE_SIZE);

  res.json(
    users.map((u) => ({
      id: u.id,
      username: u.username,
      avatar_url: u.avatar_url,
      total_earnings: u.total_earned_usdc,
    }))
  );
});

router.get("/:id/streak", authenticate, async (req, res) => {
  const { id } = z.object({ id: z.string() }).parse(req.params);
  if (id !== req.user!.sub) throw createError("Forbidden", 403, "FORBIDDEN");

  const streak = await loadStreakOrNull("GET /users/:id/streak", id, () => getStreak(id));
  if (!streak) throw createError("User not found", 404);

  res.json({
    streak: streak.streak,
    last_play_day: streak.lastPlayDay,
    repair_available: streak.repairAvailable,
  });
});

router.get("/me/referrals/stats", authenticate, async (req, res) => {
  const stats = await getReferralStats(req.user!.sub);

  res.json({
    referralCode: stats.referralCode,
    invitesSent: stats.invitesSent,
    conversions: stats.conversions,
    totalEarned: stroopsToUsdc(stats.totalEarnedStroops),
    totalEarnedUsdc: stroopsToUsdc(stats.totalEarnedStroops),
  });
});

router.get("/me/referrals", authenticate, async (req, res) => {
  const userId = req.user!.sub;
  const referralCode = await ensureUserReferralCode(userId);
  const vanityResult = await query<{ vanity_slug: string | null }>(
    "SELECT vanity_slug FROM users WHERE id = $1 AND deleted_at IS NULL",
    [userId]
  );
  const vanitySlug = vanityResult.rows[0]?.vanity_slug ?? null;

  const referredResult = await query<{
    id: string;
    username: string;
    display_name: string;
    avatar_url: string | null;
    created_at: string;
    paid: boolean;
  }>(
    `SELECT
       u.id,
       u.username,
       u.display_name,
       u.avatar_url,
       u.created_at,
       COALESCE(rp.status = 'sent', FALSE) AS paid
     FROM referrals r
     JOIN users u ON r.referred_id = u.id
     LEFT JOIN referral_payouts rp ON r.id = rp.referral_id AND rp.status = 'sent'
     WHERE r.referrer_id = $1 AND u.deleted_at IS NULL
     ORDER BY u.created_at DESC`,
    [userId]
  );

  const totalsResult = await query<{
    pending_stroops: string;
    confirmed_stroops: string;
  }>(
    `SELECT
       COALESCE(SUM(CASE WHEN referrer_id = $1 AND status = 'pending' THEN referrer_amount_stroops ELSE 0 END), 0)::text AS pending_stroops,
       COALESCE(SUM(CASE WHEN referrer_id = $1 AND status = 'sent' THEN referrer_amount_stroops ELSE 0 END), 0)::text AS confirmed_stroops
     FROM referral_payouts
     WHERE referrer_id = $1`,
    [userId]
  );

  const totals = totalsResult.rows[0] || { pending_stroops: "0", confirmed_stroops: "0" };

  res.json({
    referralCode: vanitySlug ?? referralCode,
    vanitySlug,
    referredUsers: referredResult.rows.map((row) => ({
      id: row.id,
      username: row.username,
      displayName: row.display_name,
      avatarUrl: row.avatar_url,
      joinedAt: row.created_at,
      bonusPaid: row.paid,
    })),
    bonusStatus: {
      pendingUsdc: stroopsToUsdc(BigInt(totals.pending_stroops)),
      confirmedUsdc: stroopsToUsdc(BigInt(totals.confirmed_stroops)),
    },
  });
});

router.patch("/me/referral-code", authenticate, async (req, res) => {
  const parsed = z
    .object({
      vanitySlug: z
        .string()
        .trim()
        .toLowerCase()
        .min(3)
        .max(32)
        .regex(/^[a-z0-9-]+$/),
    })
    .strict()
    .safeParse(req.body);
  if (
    !parsed.success ||
    /^(admin|support|api|www|help|official|brandblitz)$/.test(parsed.data.vanitySlug)
  ) {
    throw createError(
      "Vanity slug must be 3-32 lowercase letters, numbers, or hyphens",
      400,
      "INVALID_VANITY_SLUG"
    );
  }

  try {
    await setUserVanitySlug(req.user!.sub, parsed.data.vanitySlug);
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      (error as { code?: string }).code === "23505"
    ) {
      throw createError("That vanity slug is already in use", 409, "VANITY_SLUG_TAKEN");
    }
    throw error;
  }

  res.json({ vanitySlug: parsed.data.vanitySlug });
});

router.post("/streaks/repair", authenticate, async (req, res) => {
  const repaired = await repairStreak(req.user!.sub);
  if (!repaired) {
    throw createError("Monthly streak repair already used", 409, "STREAK_REPAIR_LIMIT");
  }

  res.json(repaired);
});

/**
 * GET /users/profile/:username
 * Public profile — display name, stats. No auth required.
 * Returns a redirect field if the username has been renamed.
 */
router.get("/profile/:username", optionalAuth, apiLimiter, async (req, res) => {
  const { username } = z.object({ username: z.string() }).parse(req.params);

  // Check for username redirect first
  const redirectTarget = await redis.get(`username:redirect:${username}`);
  if (redirectTarget) {
    res.json({ redirect: redirectTarget });
    return;
  }

  const user = await getUserPublicProfileByUsername(username);
  if (!user) throw createError("User not found", 404);

  if (req.user?.sub) {
    const blocked = await query(
      "SELECT 1 FROM user_blocks WHERE blocker_id = $1 AND blocked_id = $2",
      [req.user.sub, user.id]
    );
    if (blocked.rows.length > 0) throw createError("User not found", 404);
  }

  const isOwner = req.user?.sub === user.id;

  res.json({
    user: {
      userId: isOwner ? user.id : undefined,
      displayName: user.display_name,
      username: user.username,
      league: user.league,
      totalEarned: user.total_earned_usdc,
      totalChallenges: user.challenges_played,
      avatarUrl: user.avatar_url,
      streak: user.streak,
      createdAt: user.created_at,
      isOwner,
    },
  });
});

/**
 * GET /users/:username/public
 * Public profile — username, avatar, join date, win count, total sessions,
 * accuracy, league, and the 6 most recently awarded badges.
 * No authentication required. Returns 404 for unknown, deleted, or suspended users.
 */
router.get("/:username/public", apiLimiter, async (req, res) => {
  const { username } = z.object({ username: z.string() }).parse(req.params);

  // Fetch the user row — only active, non-deleted accounts are visible.
  const userResult = await query<{
    id: string;
    username: string;
    display_name: string;
    avatar_url: string | null;
    created_at: string;
    league: "bronze" | "silver" | "gold" | null;
    status: string;
    deleted_at: string | null;
    pinned_badges?: string[] | null;
  }>(
    `SELECT id, username, display_name, avatar_url, created_at, league, status, deleted_at, pinned_badges
     FROM users
     WHERE username = $1
     LIMIT 1`,
    [username]
  );

  const user = userResult.rows[0];

  // 404 for unknown, GDPR-erased (deleted_at set), or suspended accounts.
  // We return 404 in all cases — never 403 — to avoid user enumeration.
  if (!user || user.deleted_at !== null || user.status !== "active") {
    throw createError("User not found", 404);
  }

  // Session stats: win_count (completed, non-practice), total_sessions_played,
  // and accuracy_pct (rounds with score > 0 / total rounds across completed sessions).
  const statsResult = await query<{
    win_count: string;
    total_sessions_played: string;
    correct_rounds: string;
    total_rounds: string;
  }>(
    `SELECT
       COUNT(*) FILTER (WHERE status = 'completed' AND is_practice = FALSE)  AS win_count,
       COUNT(*) FILTER (WHERE status = 'completed')                          AS total_sessions_played,
       (
         COUNT(*) FILTER (WHERE status = 'completed' AND round_1_score > 0)
         + COUNT(*) FILTER (WHERE status = 'completed' AND round_2_score > 0)
         + COUNT(*) FILTER (WHERE status = 'completed' AND round_3_score > 0)
       )                                                                      AS correct_rounds,
       (COUNT(*) FILTER (WHERE status = 'completed') * 3)                    AS total_rounds
     FROM game_sessions
     WHERE user_id = $1`,
    [user.id]
  );

  const stats = statsResult.rows[0];
  const winCount = parseInt(stats.win_count, 10);
  const totalSessionsPlayed = parseInt(stats.total_sessions_played, 10);
  const correctRounds = parseInt(stats.correct_rounds, 10);
  const totalRounds = parseInt(stats.total_rounds, 10);
  const accuracyPct = totalRounds > 0 ? Math.round((correctRounds / totalRounds) * 100) : 0;

  // League: most recent assignment for the current (or last) week.
  const leagueResult = await query<{
    league: string;
    rank_in_group: number | null;
    week_start: string;
    weekly_points: string;
  }>(
    `SELECT league, rank_in_group, week_start, weekly_points
     FROM league_assignments
     WHERE user_id = $1
     ORDER BY week_start DESC
     LIMIT 1`,
    [user.id]
  );

  const leagueRow = leagueResult.rows[0] ?? null;
  const league = leagueRow
    ? {
        tier: leagueRow.league,
        rank: leagueRow.rank_in_group,
        season: leagueRow.week_start,
      }
    : null;

  // Badges: 6 most recently awarded, enriched with definition metadata.
  const badgesResult = await query<{
    badge_slug: string;
    awarded_at: string;
  }>(
    `SELECT badge_slug, awarded_at
     FROM user_badges
     WHERE user_id = $1
     ORDER BY awarded_at DESC
     LIMIT 6`,
    [user.id]
  );

  const { BADGE_DEFINITIONS } = await import("../services/badges");
  const defMap = new Map(BADGE_DEFINITIONS.map((d) => [d.slug, d]));

  const badges = badgesResult.rows.map((row) => {
    const def = defMap.get(row.badge_slug);
    return {
      slug: row.badge_slug,
      name: def?.name ?? row.badge_slug,
      description: def?.description ?? "",
      iconUrl: def?.iconUrl ?? null,
      awardedAt: row.awarded_at,
    };
  });

  const pinnedBadgeDetails = (user.pinned_badges ?? []).map((slug) => {
    const def = defMap.get(slug);
    return {
      slug,
      name: def?.name ?? slug,
      description: def?.description ?? "",
      iconUrl: def?.iconUrl ?? null,
    };
  });

  res.json({
    userId: user.id,
    username: user.username,
    displayName: user.display_name,
    avatarUrl: user.avatar_url,
    joinedAt: user.created_at,
    winCount,
    totalSessionsPlayed,
    accuracyPct,
    league,
    badges,
    pinnedBadges: user.pinned_badges ?? [],
    pinned_badges: user.pinned_badges ?? [],
    pinnedBadgeDetails,
  });
});

/**
 * GET /users/:id/badges
 * Returns all 8 badge definitions merged with the user's earned status.
 * Earned badges include awarded_at; locked badges are included with earned=false.
 */
router.get("/:id/badges", authenticate, async (req, res) => {
  const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
  if (id !== req.user!.sub) throw createError("Forbidden", 403, "FORBIDDEN");

  const badges = await getBadgesForUser(id);
  res.json({ badges });
});

/**
 * GET /users/:username/activity
 * Returns 365 days of activity (date and session_count) for the trailing year.
 * Public endpoint - no authentication required.
 */
router.get("/:username/activity", apiLimiter, async (req, res) => {
  const { username } = z.object({ username: z.string() }).parse(req.params);

  const user = await getUserPublicProfileByUsername(username);
  if (!user) throw createError("User not found", 404);

  const activity = await getUserActivity(user.id);
  res.json(activity);
});

/**
 * PATCH /users/me/wallet
 */
router.patch("/me/wallet", authenticate, async (req, res) => {
  const { stellarAddress } = z
    .object({ stellarAddress: z.string().min(56).max(70) })
    .strict()
    .parse(req.body);

  await updateUserWallet(req.user!.sub, stellarAddress);
  res.json({ success: true });
});

/**
 * PATCH /users/me/profile
 * Update display name and/or username. Triggers cache revalidation
 * so Next.js pages reflect the new values immediately.
 */
router.patch("/me/profile", authenticate, async (req, res) => {
  const body = z
    .object({
      displayName: z.string().trim().min(1).max(100).optional(),
      username: z
        .string()
        .trim()
        .min(1)
        .max(30)
        .regex(/^[a-z0-9-]+$/, "Username may only contain lowercase letters, numbers, and hyphens")
        .optional(),
    })
    .parse(req.body);

  if (!body.displayName && !body.username) {
    throw createError("Nothing to update", 400);
  }

  const { oldUsername, newUsername } = await updateUserProfile(req.user!.sub, body);

  // Store redirect for old username (so visiting /profile/<old> redirects to new URL)
  if (oldUsername && oldUsername !== newUsername) {
    await redis.set(`username:redirect:${oldUsername}`, newUsername, "EX", 86400 * 365);
  }

  // Trigger Next.js cache revalidation so profile pages reflect the new data
  const revalidatePaths = [`/profile/${oldUsername}`, `/profile/${newUsername}`];

  try {
    await fetch(`${config.WEB_URL}/api/revalidate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        secret: config.WEBHOOK_SECRET,
        paths: revalidatePaths,
        tags: [`profile-${oldUsername}`, `profile-${newUsername}`],
      }),
    });
  } catch {
    // Non-critical — stale cache will eventually expire
    logger.warn("Failed to trigger cache revalidation for profile update", {
      oldUsername,
      newUsername,
    });
  }

  // Token rotation: revoke the old token and issue a new one
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;
  if (token) {
    await redis.set(tokenRevocationKey(token), "1", "EX", tokenTtlSeconds(req.user!));
  }

  const updatedUser = await findUserById(req.user!.sub);
  const newToken = signAccessToken({
    id: updatedUser!.id,
    email: updatedUser!.email,
    role: req.user!.role,
  });

  res.json({ success: true, oldUsername, newUsername, token: newToken });
});

/**
 * POST /users/me/phone/send
 * Send SMS verification code via Twilio.
 */
router.post("/me/phone/send", authenticate, phoneRateLimit, async (req, res) => {
  const { phone } = z.object({ phone: z.string().min(1) }).parse(req.body);
  const normalizedPhone = normalizePhoneNumber(phone);

  await sendVerificationCode(normalizedPhone);
  res.json({ success: true });
});

/**
 * POST /users/me/phone/verify
 * Confirm SMS verification code. Marks phone as verified.
 */
router.post("/me/phone/verify", authenticate, async (req, res) => {
  const { phone, code } = z
    .object({ phone: z.string(), code: z.string().length(6) })
    .parse(req.body);

  const normalizedPhone = normalizePhoneNumber(phone);
  const phoneHash = hashPhoneNumber(normalizedPhone);

  const existingUser = await findUserByPhoneHash(phoneHash);
  if (existingUser && existingUser.id !== req.user!.sub) {
    throw createError("Phone number already associated with another account", 409);
  }

  // verifyOtpWithBruteForceProtection throws 429 (with retryAfter) on lockout,
  // 400 on wrong code, and nothing on success.
  try {
    await verifyOtpWithBruteForceProtection(normalizedPhone, code);
  } catch (err: unknown) {
    if (
      err instanceof Error &&
      (err as ApiError).statusCode === 429 &&
      (err as ApiError).retryAfter != null
    ) {
      res.set("Retry-After", String((err as ApiError).retryAfter));
    }
    throw err;
  }

  const existingKey = `phone:hash:${phoneHash}`;
  await markPhoneVerified(req.user!.sub, phoneHash);
  await redis.set(existingKey, req.user!.sub, "EX", 86400 * 365);

  res.json({ success: true });
});

/**
 * GET /users/me/notifications
 * Returns the 50 most recent unread notifications for the authenticated user.
 */
router.get("/me/notifications", authenticate, async (req, res) => {
  const result = await query<{
    id: string;
    type: string;
    payload: Record<string, unknown>;
    read_at: string | null;
    created_at: string;
  }>(
    `SELECT id, type, payload, read_at, created_at
     FROM notifications
     WHERE user_id = $1
     ORDER BY created_at DESC
     LIMIT 50`,
    [req.user!.sub]
  );

  res.json({ notifications: result.rows });
});

/**
 * PATCH /users/me/notifications/:id/read
 * Marks a single notification as read.
 */
router.patch("/me/notifications/:id/read", authenticate, async (req, res) => {
  const { id } = z.object({ id: z.string().uuid() }).parse(req.params);

  const result = await query<{ id: string }>(
    `UPDATE notifications
     SET read_at = NOW()
     WHERE id = $1 AND user_id = $2 AND read_at IS NULL
     RETURNING id`,
    [id, req.user!.sub]
  );

  if (result.rows.length === 0) {
    throw createError("Notification not found", 404);
  }

  res.json({ success: true });
});

/**
 * PATCH /users/me/notifications/read-all
 * Marks all unread notifications as read.
 */
router.patch("/me/notifications/read-all", authenticate, async (req, res) => {
  await query(`UPDATE notifications SET read_at = NOW() WHERE user_id = $1 AND read_at IS NULL`, [
    req.user!.sub,
  ]);

  res.json({ success: true });
});

const PushSubscriptionSchema = z
  .object({
    endpoint: z.string().url().max(2048),
    keys: z
      .object({
        p256dh: z.string().min(1).max(255),
        auth: z.string().min(1).max(255),
      })
      .strict(),
    user_agent: z.string().max(512).optional(),
  })
  .strict();

/**
 * GET /users/me/push/config
 * Exposes whether Web Push is configured and the VAPID public key used by
 * `PushManager.subscribe()` in the browser.
 */
router.get("/me/push/config", authenticate, (_req, res) => {
  res.json({
    configured: isWebPushConfigured(),
    public_key: getWebPushPublicKey(),
  });
});

/**
 * GET /users/me/push/subscriptions
 * Lists the authenticated user's registered devices plus their push opt-in.
 */
router.get("/me/push/subscriptions", authenticate, async (req, res) => {
  const preference = await query<{ push_notifications_enabled: boolean }>(
    `SELECT push_notifications_enabled FROM users WHERE id = $1`,
    [req.user!.sub]
  );

  const subscriptions = await query<{
    id: string;
    endpoint: string;
    user_agent: string | null;
    last_used_at: string | null;
    created_at: string;
  }>(
    `SELECT id, endpoint, user_agent, last_used_at, created_at
     FROM push_subscriptions
     WHERE user_id = $1
     ORDER BY created_at DESC`,
    [req.user!.sub]
  );

  res.json({
    enabled: preference.rows[0]?.push_notifications_enabled ?? true,
    subscriptions: subscriptions.rows,
  });
});

/**
 * POST /users/me/push/subscriptions
 * Registers (or refreshes) a browser push subscription. Registering a device
 * also opts the user back in to push if they had disabled it earlier.
 */
router.post("/me/push/subscriptions", authenticate, async (req, res) => {
  const body = PushSubscriptionSchema.parse(req.body);

  if (!isSafePushEndpoint(body.endpoint)) {
    throw createError("Invalid push endpoint", 400, "INVALID_PUSH_ENDPOINT");
  }

  if (!isWebPushConfigured()) {
    throw createError("Web push is not configured", 503, "PUSH_NOT_CONFIGURED");
  }

  const userAgent = body.user_agent ?? req.headers["user-agent"] ?? null;

  const result = await query<{ id: string }>(
    `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, user_agent)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (user_id, endpoint)
     DO UPDATE SET
       p256dh = EXCLUDED.p256dh,
       auth = EXCLUDED.auth,
       user_agent = EXCLUDED.user_agent,
       failure_count = 0,
       updated_at = NOW()
     RETURNING id`,
    [req.user!.sub, body.endpoint, body.keys.p256dh, body.keys.auth, userAgent]
  );

  await query(
    `UPDATE users SET push_notifications_enabled = TRUE, updated_at = NOW() WHERE id = $1`,
    [req.user!.sub]
  );

  res.status(201).json({ success: true, id: result.rows[0]?.id });
});

/**
 * DELETE /users/me/push/subscriptions
 * Removes a single device subscription (used on browser unsubscribes).
 */
router.delete("/me/push/subscriptions", authenticate, async (req, res) => {
  const { endpoint } = z.object({ endpoint: z.string().url().max(2048) }).parse(req.body);
  const removed = await removePushSubscription(req.user!.sub, endpoint);
  res.json({ success: true, removed });
});

/**
 * PATCH /users/me/push/preferences
 * Toggles push delivery independently of in-app notifications.
 */
router.patch("/me/push/preferences", authenticate, async (req, res) => {
  const { enabled } = z.object({ enabled: z.boolean() }).strict().parse(req.body);

  await query(
    `UPDATE users SET push_notifications_enabled = $2, updated_at = NOW() WHERE id = $1`,
    [req.user!.sub, enabled]
  );

  res.json({ success: true, enabled });
});

/**
 * GET /users/me/notification-preferences
 * Returns notification preferences for all categories (payout, badge, streak, referral).
 */
router.get("/me/notification-preferences", authenticate, async (req, res) => {
  const prefs = await getNotificationPreferences(req.user!.sub);
  res.json({ preferences: prefs });
});

/**
 * PATCH /users/me/notification-preferences/:category
 * Update a single notification preference category.
 * Body: { enabled: boolean }
 */
router.patch("/me/notification-preferences/:category", authenticate, async (req, res) => {
  const { category } = req.params;
  const parsed = z.object({ enabled: z.boolean() }).safeParse(req.body);

  if (!parsed.success) {
    throw createError("Invalid request body", 400, "INVALID_BODY");
  }

  const validCategories = ["payout", "badge", "streak", "referral"];
  if (!validCategories.includes(category)) {
    throw createError(
      `Invalid category. Must be one of: ${validCategories.join(", ")}`,
      400,
      "INVALID_CATEGORY"
    );
  }

  const updated = await updateNotificationPreference(req.user!.sub, category, parsed.data.enabled);
  if (!updated) {
    throw createError("Failed to update notification preference", 500);
  }

  res.json({ preference: updated });
});

/**
 * GET /users/me/badges
 * Returns all badges earned by the authenticated user, ordered by awarded_at descending.
 * Supports optional ?category= filter.
 */
router.get("/me/badges", authenticate, async (req, res) => {
  const parsed = z
    .object({
      category: z.string().optional(),
    })
    .safeParse(req.query);

  if (!parsed.success) {
    throw createError("Invalid query parameters", 400, "INVALID_QUERY");
  }

  const { category } = parsed.data;

  const result = await query<{
    id: string;
    badge_id: string;
    badge_name: string;
    badge_description: string;
    icon_url: string;
    awarded_at: string;
    trigger_event: string;
    category: string;
  }>(
    `SELECT
       ub.id,
       ub.badge_slug AS badge_id,
       bd.name AS badge_name,
       bd.description AS badge_description,
       bd.icon_url,
       ub.awarded_at,
       bd.category,
       bd.criteria AS trigger_event
     FROM user_badges ub
     LEFT JOIN badge_definitions bd ON ub.badge_slug = bd.slug
     WHERE ub.user_id = $1
     ${category ? "AND bd.category = $2" : ""}
     ORDER BY ub.awarded_at DESC`,
    category ? [req.user!.sub, category] : [req.user!.sub]
  );

  res.json({
    items: result.rows,
    total: result.rows.length,
  });
});

/**
 * GET /users/me/earnings
 * Returns paginated USDC payout history for the authenticated user.
 * Supports status filtering (pending | settled | failed | all).
 * Cursor-based pagination with default limit 25, max 100.
 */
router.get("/me/earnings", authenticate, requireActiveUser, async (req, res) => {
  const parsed = z
    .object({
      status: z.enum(["pending", "settled", "failed", "all"]).default("all"),
      cursor: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(100).default(25),
    })
    .safeParse(req.query);

  if (!parsed.success) {
    throw createError("Invalid query parameters", 400, "INVALID_QUERY");
  }

  const { status, cursor, limit } = parsed.data;
  const userId = req.user!.sub;

  let statusFilter = "";
  const params: unknown[] = [userId];
  let paramIndex = 2;

  if (status !== "all") {
    statusFilter = `AND p.status = $${paramIndex}`;
    params.push(status);
    paramIndex++;
  }

  const decodeCursorSafe = (c: string | undefined) => {
    if (!c) return null;
    try {
      const decoded = JSON.parse(Buffer.from(c, "base64url").toString("utf8"));
      return decoded;
    } catch {
      return null;
    }
  };

  let cursorWhere = "";
  if (cursor) {
    const decoded = decodeCursorSafe(cursor);
    if (decoded && decoded.created_at && decoded.id) {
      cursorWhere = `AND (p.created_at < $${paramIndex} OR (p.created_at = $${paramIndex} AND p.id < $${paramIndex + 1}))`;
      params.push(decoded.created_at, decoded.id);
      paramIndex += 2;
    }
  }

  const payoutsResult = await query<{
    payout_id: string;
    amount_usdc: string;
    status: string;
    created_at: string;
    settled_at: string | null;
    stellar_tx_hash: string | null;
    challenge_id: string;
    id: string;
  }>(
    `SELECT
       p.id AS payout_id,
       (p.amount_stroops::numeric / 10000000)::numeric(20,7)::text AS amount_usdc,
       p.status,
       p.created_at,
       p.updated_at AS settled_at,
       p.tx_hash AS stellar_tx_hash,
       p.challenge_id,
       p.id
     FROM payouts p
     WHERE p.user_id = $1 ${statusFilter} ${cursorWhere}
     ORDER BY p.created_at DESC, p.id DESC
     LIMIT $${paramIndex}`,
    [...params, limit + 1]
  );

  const payouts = payoutsResult.rows.slice(0, limit);
  const hasMore = payoutsResult.rows.length > limit;

  const totalsResult = await query<{
    lifetime_earned_usdc: string;
    pending_usdc: string;
  }>(
    `SELECT
       COALESCE((SUM(CASE WHEN p.status IN ('sent', 'confirmed') THEN p.amount_stroops ELSE 0 END)::numeric / 10000000)::numeric(20,7)::text, '0') AS lifetime_earned_usdc,
       COALESCE((SUM(CASE WHEN p.status = 'pending' THEN p.amount_stroops ELSE 0 END)::numeric / 10000000)::numeric(20,7)::text, '0') AS pending_usdc
     FROM payouts
     WHERE user_id = $1`,
    [userId]
  );

  const totals = totalsResult.rows[0] || {
    lifetime_earned_usdc: "0",
    pending_usdc: "0",
  };

  const nextCursor =
    hasMore && payouts.length > 0
      ? Buffer.from(
          JSON.stringify({
            created_at: payouts[payouts.length - 1]!.created_at,
            id: payouts[payouts.length - 1]!.payout_id,
          })
        ).toString("base64url")
      : null;

  res.json({
    items: payouts.map((p) => ({
      payout_id: p.payout_id,
      amount_usdc: p.amount_usdc,
      status: p.status,
      created_at: p.created_at,
      settled_at: p.settled_at,
      stellar_tx_hash: p.stellar_tx_hash,
      challenge_id: p.challenge_id,
    })),
    totals: {
      lifetime_earned_usdc: totals.lifetime_earned_usdc,
      pending_usdc: totals.pending_usdc,
    },
    nextCursor,
  });
});

/**
 * GET /users/me/referrals (enhanced)
 * Returns referrals where the authenticated user is the referrer.
 * Each item includes bonus_status (pending | paid | expired) derived from referral_payouts table.
 * Supports optional status filter (pending | paid | expired | all).
 */
router.get("/me/referrals", authenticate, async (req, res) => {
  const parsed = z
    .object({
      status: z.enum(["pending", "paid", "expired", "all"]).default("all"),
    })
    .safeParse(req.query);

  if (!parsed.success) {
    throw createError("Invalid query parameters", 400, "INVALID_QUERY");
  }

  const { status } = parsed.data;
  const userId = req.user!.sub;

  const referralCode = await ensureUserReferralCode(userId);

  let statusFilter = "";
  const params: unknown[] = [userId];

  if (status !== "all") {
    statusFilter = `AND rp.status = $2`;
    params.push(status);
  }

  const referralsResult = await query<{
    referral_id: string;
    referred_user_id: string;
    referred_username: string;
    joined_at: string;
    activated_at: string | null;
    bonus_status: string;
    bonus_amount_usdc: string;
  }>(
    `SELECT
       r.id AS referral_id,
       r.referred_id AS referred_user_id,
       CASE WHEN u.deleted_at IS NOT NULL THEN '[deleted]' ELSE u.username END AS referred_username,
       u.created_at AS joined_at,
       CASE WHEN r.rewarded = TRUE THEN u.created_at ELSE NULL END AS activated_at,
       COALESCE(rp.status, 'pending') AS bonus_status,
       COALESCE((rp.referrer_amount_stroops::numeric / 10000000)::numeric(20,7)::text, '0') AS bonus_amount_usdc
     FROM referrals r
     JOIN users u ON r.referred_id = u.id
     LEFT JOIN referral_payouts rp ON r.id = rp.referral_id
     WHERE r.referrer_id = $1 ${statusFilter}
     ORDER BY u.created_at DESC`,
    params
  );

  const totalsResult = await query<{
    total_referrals: string;
    total_paid: string;
    total_pending_bonuses_usdc: string;
  }>(
    `SELECT
       COUNT(DISTINCT r.id)::text AS total_referrals,
       COUNT(DISTINCT CASE WHEN rp.status = 'sent' THEN r.id END)::text AS total_paid,
       COALESCE((SUM(CASE WHEN rp.status = 'pending' THEN rp.referrer_amount_stroops ELSE 0 END)::numeric / 10000000)::numeric(20,7)::text, '0') AS total_pending_bonuses_usdc
     FROM referrals r
     LEFT JOIN referral_payouts rp ON r.id = rp.referral_id
     WHERE r.referrer_id = $1`,
    [userId]
  );

  const totals = totalsResult.rows[0] || {
    total_referrals: "0",
    total_paid: "0",
    total_pending_bonuses_usdc: "0",
  };

  res.json({
    referralCode,
    referrals: referralsResult.rows,
    summary: {
      total_referrals: parseInt(totals.total_referrals, 10),
      total_paid: parseInt(totals.total_paid, 10),
      total_pending_bonuses_usdc: totals.total_pending_bonuses_usdc,
    },
  });
});

export default router;
