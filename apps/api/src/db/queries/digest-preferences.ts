import { query } from "../index";

export type DigestFrequency = "daily" | "weekly" | "monthly";

export interface BrandDigestPreferences {
  brand_id: string;
  enabled: boolean;
  frequency: DigestFrequency;
  last_sent_at: string | null;
  created_at: string;
  updated_at: string;
}

export const DEFAULT_DIGEST_PREFERENCES: Pick<BrandDigestPreferences, "enabled" | "frequency"> = {
  enabled: false,
  frequency: "weekly",
};

export async function getBrandDigestPreferences(
  brandId: string
): Promise<BrandDigestPreferences | null> {
  const result = await query<BrandDigestPreferences>(
    `SELECT brand_id, enabled, frequency, last_sent_at, created_at, updated_at
     FROM brand_digest_preferences
     WHERE brand_id = $1`,
    [brandId]
  );
  return result.rows[0] ?? null;
}

export async function upsertBrandDigestPreferences(
  brandId: string,
  input: { enabled: boolean; frequency: DigestFrequency }
): Promise<BrandDigestPreferences> {
  const result = await query<BrandDigestPreferences>(
    `INSERT INTO brand_digest_preferences (brand_id, enabled, frequency)
     VALUES ($1, $2, $3)
     ON CONFLICT (brand_id) DO UPDATE
       SET enabled = EXCLUDED.enabled,
           frequency = EXCLUDED.frequency,
           updated_at = NOW()
     RETURNING brand_id, enabled, frequency, last_sent_at, created_at, updated_at`,
    [brandId, input.enabled, input.frequency]
  );
  return result.rows[0];
}
