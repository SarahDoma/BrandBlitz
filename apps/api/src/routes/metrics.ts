import { timingSafeEqual } from "node:crypto";
import { Router, type Request } from "express";
import { registry } from "../lib/metrics";
import { updatePoolMetrics } from "../db";
import { config } from "../lib/config";

const router = Router();

/**
 * GET /metrics
 *
 * Prometheus scraping endpoint — exposes application and database pool metrics.
 *
 * Access model (#682): shared bearer token. Scrapes must send
 * `Authorization: Bearer <METRICS_TOKEN>`. The route is not under
 * `authenticate`/`requireAdmin` because Prometheus has no user session, so the
 * token is the credential. When `METRICS_TOKEN` is unset or shorter than 16
 * characters, every request is rejected (fail closed). Update the scrape job
 * with `authorization: { credentials: <token> }` when the token is configured.
 */
function hasValidMetricsToken(req: Request): boolean {
  const expectedToken = config.METRICS_TOKEN;
  if (!expectedToken) return false;
  const header = req.header("authorization");
  if (!header?.startsWith("Bearer ")) return false;
  const supplied = Buffer.from(header.slice("Bearer ".length));
  const expected = Buffer.from(expectedToken);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

router.get("/", async (req, res) => {
  if (!hasValidMetricsToken(req)) {
    res.status(401).json({ error: "Metrics require a valid bearer token" });
    return;
  }

  // Sample pool stats at scrape time to reflect current state
  updatePoolMetrics();

  res.setHeader("Content-Type", registry.contentType);
  const metrics = await registry.metrics();
  res.status(200).end(metrics);
});

export default router;
