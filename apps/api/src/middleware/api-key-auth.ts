import type { Request, Response, NextFunction } from "express";
import crypto from "node:crypto";
import { query } from "../db";
import { config } from "../lib/config";
import { redis } from "../lib/redis";
import { findUserById } from "../db/queries/users";
import { scopesAllowPath, requiredScopeFor } from "./api-key-scopes";

export interface ApiKeyRow {
  id: string;
  user_id: string;
  name: string;
  key_prefix: string;
  scopes: string[];
  revoked_at: string | null;
  last_used_at?: string | null;
}

/** Minimum interval between `last_used_at` writes for the same API key. */
export const API_KEY_LAST_USED_THRESHOLD_MS = 5 * 60 * 1000;

// In-process debounce so repeated requests within the threshold skip the write.
const lastUsedUpdateAttempt = new Map<string, number>();

function maybeUpdateLastUsedAt(keyRow: ApiKeyRow): void {
  const now = Date.now();
  const dbLastUsed = keyRow.last_used_at ? Date.parse(keyRow.last_used_at) : Number.NaN;
  const lastAttempt = lastUsedUpdateAttempt.get(keyRow.id) ?? 0;
  const baseline = Math.max(Number.isNaN(dbLastUsed) ? 0 : dbLastUsed, lastAttempt);

  if (now - baseline < API_KEY_LAST_USED_THRESHOLD_MS) return;

  lastUsedUpdateAttempt.set(keyRow.id, now);
  query("UPDATE api_keys SET last_used_at = NOW() WHERE id = $1", [keyRow.id]).catch(() => {
    // Auth must still succeed if the write fails; allow a later attempt.
    lastUsedUpdateAttempt.delete(keyRow.id);
  });
}

export function extractApiKey(req: Request): string | null {
  const customHeader = req.headers["x-api-key"];
  if (typeof customHeader === "string" && customHeader.trim()) {
    return customHeader.trim();
  }
  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith("Bearer bb_")) {
    return authHeader.slice(7).trim();
  }
  return null;
}

export interface AuthenticateApiKeyOptions {
  /**
   * Optional-auth routes: a key whose scopes do not cover the route is treated
   * as anonymous (returns false) instead of being rejected with 403.
   */
  optional?: boolean;
}

export async function authenticateApiKey(
  apiKey: string,
  req: Request,
  res: Response,
  next: NextFunction,
  options: AuthenticateApiKeyOptions = {}
): Promise<boolean> {
  // Enforce read-only access (GET, HEAD, OPTIONS only)
  if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS") {
    res.status(403).json({
      error: "Personal API keys are restricted to read-only endpoints",
      code: "API_KEY_READ_ONLY",
    });
    return true;
  }

  const hash = crypto.createHash("sha256").update(apiKey).digest("hex");
  const cacheKey = `apikey:hash:${hash}`;
  let cached = await redis.get(cacheKey).catch(() => null);

  let keyRow: ApiKeyRow | null = null;
  if (cached) {
    try {
      keyRow = JSON.parse(cached);
    } catch {
      keyRow = null;
    }
  }

  if (!keyRow) {
    const result = await query<ApiKeyRow>(
      `SELECT id, user_id, name, key_prefix, scopes, revoked_at, last_used_at
       FROM api_keys
       WHERE key_hash = $1 AND revoked_at IS NULL`,
      [hash]
    );
    if (result.rows.length === 0) {
      res.status(401).json({ error: "Invalid or revoked API key", code: "INVALID_API_KEY" });
      return true;
    }
    keyRow = result.rows[0];
    await redis.set(cacheKey, JSON.stringify(keyRow), "EX", 300).catch(() => null);
  }

  // The owner must still be an active account. This runs on every request, so a
  // cached key row can never outlive a suspension or deletion (#1481).
  const owner = await findUserById(keyRow.user_id);
  if (!owner) {
    if (options.optional) return false;
    res.status(401).json({
      error: "API key owner no longer exists",
      code: "INVALID_API_KEY",
    });
    return true;
  }
  if (owner.status === "suspended" || owner.suspended_at) {
    if (options.optional) return false;
    res.status(403).json({
      error: "Your account has been suspended. Please contact support for assistance.",
      code: "ACCOUNT_SUSPENDED",
    });
    return true;
  }

  // Scopes: a key only reaches the routes its scopes cover (#1480).
  const path = `${req.baseUrl ?? ""}${req.path}`;
  if (!scopesAllowPath(keyRow.scopes, path)) {
    if (options.optional) return false;
    res.status(403).json({
      error: "API key scope does not allow this endpoint",
      code: "INSUFFICIENT_SCOPE",
      requiredScope: requiredScopeFor(path),
    });
    return true;
  }

  // Update last_used_at asynchronously, throttled to once per window (#1482).
  maybeUpdateLastUsedAt(keyRow);

  // Set req.user
  req.user = {
    sub: keyRow.user_id,
    email: "",
    role: "user",
    iss: config.JWT_ISSUER,
    aud: config.JWT_AUDIENCE,
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 3600,
    isApiKey: true,
    apiKeyId: keyRow.id,
  };

  next();
  return true;
}
