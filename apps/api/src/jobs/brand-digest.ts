// Issue #1017: Scheduled email digest of challenge performance for brands
import { query } from "../db/index";
import { logger } from "../lib/logger";
import { getMailTransport } from "../services/mail";

export interface BrandDigestData {
  brandId: string;
  brandName: string;
  email: string;
  activeChallenges: number;
  totalPlays: number;
  completionRate: number;
  totalSpendUsdc: string;
  topPerformingChallenge?: {
    name: string;
    plays: number;
  };
}

/**
 * Compile digest data for a specific brand using stats aggregation logic.
 * Reuses patterns from apps/api/src/routes/admin/stats.ts but scoped per brand.
 */
async function getBrandDigestData(brandId: string, days: number): Promise<BrandDigestData | null> {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

  const result = await query<{
    brand_id: string;
    brand_name: string;
    email: string;
    active_challenges: number;
    total_plays: number;
    completed_plays: number;
    total_spend_usdc: string;
    top_challenge_name: string | null;
    top_challenge_plays: number | null;
  }>(
    `SELECT
       b.id AS brand_id,
       b.name AS brand_name,
       b.contact_email AS email,
       COUNT(DISTINCT c.id) AS active_challenges,
       COUNT(gs.id) AS total_plays,
       COUNT(gs.id) FILTER (WHERE gs.completed_at IS NOT NULL) AS completed_plays,
       COALESCE(SUM(p.amount_usdc), 0) AS total_spend_usdc,
       (
         SELECT ch.title
         FROM challenges ch
         JOIN game_sessions gss ON gss.challenge_id = ch.id
         WHERE ch.brand_id = b.id AND gss.created_at >= $2
         GROUP BY ch.id, ch.title
         ORDER BY COUNT(gss.id) DESC
         LIMIT 1
       ) AS top_challenge_name,
       (
         SELECT COUNT(gss.id)::int
         FROM challenges ch
         JOIN game_sessions gss ON gss.challenge_id = ch.id
         WHERE ch.brand_id = b.id AND gss.created_at >= $2
         GROUP BY ch.id
         ORDER BY COUNT(gss.id) DESC
         LIMIT 1
       ) AS top_challenge_plays
     FROM brands b
     LEFT JOIN challenges c ON c.brand_id = b.id AND c.status = 'active'
     LEFT JOIN game_sessions gs ON gs.challenge_id = c.id AND gs.created_at >= $2
     LEFT JOIN payouts p ON p.game_session_id = gs.id AND p.status = 'completed'
     WHERE b.id = $1
     GROUP BY b.id, b.name, b.contact_email`,
    [brandId, since]
  );

  if (result.rows.length === 0 || !result.rows[0].email) {
    return null;
  }

  const row = result.rows[0];
  const completionRate = row.total_plays > 0 ? (row.completed_plays / row.total_plays) * 100 : 0;

  return {
    brandId: row.brand_id,
    brandName: row.brand_name,
    email: row.email,
    activeChallenges: row.active_challenges,
    totalPlays: row.total_plays,
    completionRate: Math.round(completionRate * 100) / 100,
    totalSpendUsdc: row.total_spend_usdc,
    topPerformingChallenge:
      row.top_challenge_name && row.top_challenge_plays
        ? { name: row.top_challenge_name, plays: row.top_challenge_plays }
        : undefined,
  };
}

/** Plain-text body of a digest. */
export function renderDigestText(data: BrandDigestData, frequency: string): string {
  const lines = [
    `Hi ${data.brandName},`,
    "",
    `Here is your ${frequency} BrandBlitz performance digest.`,
    "",
    `Active challenges: ${data.activeChallenges}`,
    `Total plays: ${data.totalPlays}`,
    `Completion rate: ${data.completionRate}%`,
    `Total spend (USDC): ${data.totalSpendUsdc}`,
  ];
  if (data.topPerformingChallenge) {
    lines.push(
      `Top challenge: ${data.topPerformingChallenge.name} (${data.topPerformingChallenge.plays} plays)`
    );
  }
  return lines.join("\n");
}

/**
 * Send the digest through the configured mail transport. Resolves only when the
 * provider accepted the message; any failure rejects so the caller does not
 * record the digest as sent.
 */
async function sendDigestEmail(data: BrandDigestData, frequency: string): Promise<void> {
  await getMailTransport().send({
    to: data.email,
    subject: `Your ${frequency} BrandBlitz Performance Digest`,
    text: renderDigestText(data, frequency),
  });
  logger.info("Brand digest sent", { brandId: data.brandId, frequency });
}

/**
 * Process all brands that are due for a digest at the given frequency.
 * Idempotent: uses last_sent_at to prevent double-sending on retry.
 */
export async function processBrandDigests(frequency: "daily" | "weekly" | "monthly"): Promise<{
  processed: number;
  sent: number;
  errors: number;
}> {
  const days = frequency === "daily" ? 1 : frequency === "weekly" ? 7 : 30;
  const cooldownHours = frequency === "daily" ? 23 : frequency === "weekly" ? 167 : 719; // prevent re-send within period

  // Find brands that are enabled, match frequency, and haven't been sent within cooldown
  const brandRows = await query<{ brand_id: string; frequency: string }>(
    `SELECT brand_id, frequency
     FROM brand_digest_preferences
     WHERE enabled = TRUE
       AND frequency = $1
       AND (last_sent_at IS NULL OR last_sent_at < NOW() - INTERVAL '1 hour' * $2)
     ORDER BY COALESCE(last_sent_at, '1970-01-01'::timestamptz) ASC
     LIMIT 100`,
    [frequency, cooldownHours]
  );
  const brands = brandRows.rows;

  let sent = 0;
  let errors = 0;

  for (const { brand_id, frequency: freq } of brands) {
    try {
      const digestData = await getBrandDigestData(brand_id, days);
      if (!digestData) {
        logger.warn("Brand digest skipped: no data or email", { brandId: brand_id });
        continue;
      }

      await sendDigestEmail(digestData, freq);

      // Only after the provider accepted the message: mark as sent so a retry
      // inside the cooldown does not send it again (idempotent).
      await query(
        `UPDATE brand_digest_preferences
         SET last_sent_at = NOW(), updated_at = NOW()
         WHERE brand_id = $1`,
        [brand_id]
      );

      sent++;
    } catch (error) {
      logger.error("Brand digest failed; last_sent_at left unchanged so it can be retried", {
        brandId: brand_id,
        error: error instanceof Error ? error.message : String(error),
      });
      errors++;
    }
  }

  return { processed: brands.length, sent, errors };
}
