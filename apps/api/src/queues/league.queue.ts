import { Queue, type JobsOptions } from "bullmq";
import { redis } from "../lib/redis";
import { logger } from "../lib/logger";
import { getConfig } from "../db/queries/config";
import { logger } from "../lib/logger";
import { metrics } from "../lib/metrics";

export const leagueJobOptions = {
  attempts: 2,
  backoff: { type: "exponential", delay: 10_000 },
  removeOnComplete: { count: 50 },
  removeOnFail: { count: 50 },
} satisfies JobsOptions;

export const leagueQueue = new Queue("league", {
  connection: redis,
  defaultJobOptions: leagueJobOptions,
});

const DEFAULT_FINALIZE_CRON = "59 23 * * 0"; // Sunday 23:59 UTC
const DEFAULT_START_CRON = "0 0 * * 1"; // Monday 00:00 UTC

async function getLeagueCronSchedule(key: string, fallback: string): Promise<string> {
  try {
    const config = await getConfig(key);
    if (config && typeof config.cron === "string") {
      return config.cron;
    }
    metrics.inc("league.cron_fallback_total", { key, reason: "not_configured" });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn("Failed to read league cron config; using fallback schedule", {
      key,
      fallback,
      error: message,
    });
    metrics.inc("league.cron_fallback_total", { key, reason: "config_read_error" });
  }
  return fallback;
}

export async function ensureLeagueRepeatableJobs(): Promise<void> {
  const finalizeCron = await getLeagueCronSchedule("league_cron_finalize", DEFAULT_FINALIZE_CRON);
  const startCron = await getLeagueCronSchedule("league_cron_start", DEFAULT_START_CRON);

  const existingJobs = await leagueQueue.getRepeatableJobs();

  // Add new repeatable jobs first so a mid-flight failure never leaves zero scheduled jobs
  await leagueQueue.add(
    "finalize-week",
    {},
    {
      jobId: "league:finalize-week",
      repeat: { pattern: finalizeCron, tz: "UTC" },
    }
  );

  await leagueQueue.add(
    "start-week",
    {},
    {
      jobId: "league:start-week",
      repeat: { pattern: startCron, tz: "UTC" },
    }
  );

  // Remove stale repeatable jobs whose pattern or id no longer matches
  for (const job of existingJobs) {
    const matchesFinalize = job.id === "league:finalize-week" && job.pattern === finalizeCron;
    const matchesStart = job.id === "league:start-week" && job.pattern === startCron;
    if (!matchesFinalize && !matchesStart) {
      await leagueQueue.removeRepeatableByKey(job.key);
    }
  }

  const afterJobs = await leagueQueue.getRepeatableJobs();
  if (afterJobs.length === 0) {
    logger.warn("ensureLeagueRepeatableJobs completed with zero repeatable jobs present");
  }
}
