import request from "supertest";
import { describe, expect, it, vi } from "vitest";

vi.mock("./lib/sentry", () => ({ initSentry: vi.fn() }));
vi.mock("./routes", () => ({
  registerRoutes: (app: import("express").Express) => {
    app.get("/limited", (_req, res) => {
      res.json({ ok: true });
    });
  },
}));
vi.mock("./routes/health", async () => {
  const { Router } = await import("express");
  const router = Router();
  router.get("/", (_req, res) => {
    res.json({ status: "ok" });
  });
  return { default: router };
});
vi.mock("./routes/challenges.chat", () => ({
  handleChatUpgrade: vi.fn(),
  resetChatRooms: vi.fn(),
}));
vi.mock("./db", () => ({
  connectDb: vi.fn(),
  closeDb: vi.fn(),
  query: vi.fn(),
  pool: { query: vi.fn() },
}));
vi.mock("./db/queries/config", () => ({
  getConfig: vi.fn().mockResolvedValue({ limit: 2 }),
}));
vi.mock("./lib/redis", () => ({
  connectRedis: vi.fn(),
  redis: { disconnect: vi.fn(), ping: vi.fn(), get: vi.fn(), set: vi.fn() },
}));
vi.mock("./queues/payout.queue", () => ({ payoutQueue: { close: vi.fn() } }));
vi.mock("./queues/league.queue", () => ({ leagueQueue: { close: vi.fn() } }));
vi.mock("./queues/leaderboard-refresh.queue", () => ({
  leaderboardRefreshQueue: { close: vi.fn() },
}));
vi.mock("@brandblitz/stellar", () => ({ setLogger: vi.fn() }));

import { app } from "./index";

describe("/health rate-limit exemption (#683)", () => {
  it("never rate limits rapid health probes while the api limiter stays active", async () => {
    // The limiter fetches its max from config on the first request; the mock
    // returns 2 so the /limited probe below trips after two calls.
    const healthResponses = await Promise.all(
      Array.from({ length: 10 }, () => request(app).get("/health"))
    );
    for (const [index, res] of healthResponses.entries()) {
      expect(res.status, `health request ${index + 1} should not be 429`).toBe(200);
      expect(res.body).toEqual({ status: "ok" });
    }

    await request(app).get("/limited").expect(200);
    await request(app).get("/limited").expect(200);
    const limited = await request(app).get("/limited");
    expect(limited.status).toBe(429);
  });
});
