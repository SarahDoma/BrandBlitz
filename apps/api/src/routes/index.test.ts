import { readFileSync } from "node:fs";
import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";

// Every router imported by routes/index.ts is stubbed with a catch-all
// handler. A misplaced mount or a dropped app.use(...) then shows up as a 404
// from the probe below instead of reaching real handlers or the database.
vi.mock("./auth", async () => { const { Router } = await import("express"); const r = Router(); r.use((_req, res) => res.json({ mounted: true })); return { default: r }; });
vi.mock("./brands", async () => { const { Router } = await import("express"); const r = Router(); r.use((_req, res) => res.json({ mounted: true })); return { default: r }; });
vi.mock("./challenges", async () => { const { Router } = await import("express"); const r = Router(); r.use((_req, res) => res.json({ mounted: true })); return { default: r }; });
vi.mock("./challenge-templates", async () => { const { Router } = await import("express"); const r = Router(); r.use((_req, res) => res.json({ mounted: true })); return { default: r }; });
vi.mock("./sessions", async () => { const { Router } = await import("express"); const r = Router(); r.use((_req, res) => res.json({ mounted: true })); return { default: r }; });
vi.mock("./upload", async () => { const { Router } = await import("express"); const r = Router(); r.use((_req, res) => res.json({ mounted: true })); return { default: r }; });
vi.mock("./users", async () => { const { Router } = await import("express"); const r = Router(); r.use((_req, res) => res.json({ mounted: true })); return { default: r }; });
vi.mock("./leaderboard", async () => { const { Router } = await import("express"); const r = Router(); r.use((_req, res) => res.json({ mounted: true })); return { default: r }; });
vi.mock("./webhooks", async () => { const { Router } = await import("express"); const r = Router(); r.use((_req, res) => res.json({ mounted: true })); return { default: r }; });
vi.mock("./leagues", async () => { const { Router } = await import("express"); const r = Router(); r.use((_req, res) => res.json({ mounted: true })); return { default: r }; });
vi.mock("./admin/config", async () => { const { Router } = await import("express"); const r = Router(); r.use((_req, res) => res.json({ mounted: true })); return { default: r }; });
vi.mock("./admin/users", async () => { const { Router } = await import("express"); const r = Router(); r.use((_req, res) => res.json({ mounted: true })); return { default: r }; });
vi.mock("./admin/fraud", async () => { const { Router } = await import("express"); const r = Router(); r.use((_req, res) => res.json({ mounted: true })); return { default: r }; });
vi.mock("./admin/challenges", async () => { const { Router } = await import("express"); const r = Router(); r.use((_req, res) => res.json({ mounted: true })); return { default: r }; });
vi.mock("./admin/escrow", async () => { const { Router } = await import("express"); const r = Router(); r.use((_req, res) => res.json({ mounted: true })); return { default: r }; });
vi.mock("./admin/audit-log", async () => { const { Router } = await import("express"); const r = Router(); r.use((_req, res) => res.json({ mounted: true })); return { default: r }; });
vi.mock("./admin/payouts", async () => { const { Router } = await import("express"); const r = Router(); r.use((_req, res) => res.json({ mounted: true })); return { default: r }; });
vi.mock("./admin/stats", async () => { const { Router } = await import("express"); const r = Router(); r.use((_req, res) => res.json({ mounted: true })); return { default: r }; });
vi.mock("./admin/queue-stats", async () => { const { Router } = await import("express"); const r = Router(); r.use((_req, res) => res.json({ mounted: true })); return { default: r }; });
vi.mock("./admin/waitlist", async () => { const { Router } = await import("express"); const r = Router(); r.use((_req, res) => res.json({ mounted: true })); return { default: r }; });
vi.mock("./admin/referrals", async () => { const { Router } = await import("express"); const r = Router(); r.use((_req, res) => res.json({ mounted: true })); return { default: r }; });
vi.mock("./admin", async () => { const { Router } = await import("express"); const r = Router(); r.use((_req, res) => res.json({ mounted: true })); return { default: r }; });
vi.mock("./me/delete-account", async () => { const { Router } = await import("express"); const r = Router(); r.use((_req, res) => res.json({ mounted: true })); return { default: r }; });
vi.mock("./me/export-data", async () => { const { Router } = await import("express"); const r = Router(); r.use((_req, res) => res.json({ mounted: true })); return { default: r }; });
vi.mock("./docs", async () => { const { Router } = await import("express"); const r = Router(); r.use((_req, res) => res.json({ mounted: true })); return { default: r }; });
vi.mock("./csp-report", async () => { const { Router } = await import("express"); const r = Router(); r.use((_req, res) => res.json({ mounted: true })); return { default: r }; });
vi.mock("./legal", async () => { const { Router } = await import("express"); const r = Router(); r.use((_req, res) => res.json({ mounted: true })); return { default: r }; });
vi.mock("./config", async () => { const { Router } = await import("express"); const r = Router(); r.use((_req, res) => res.json({ mounted: true })); return { default: r }; });
vi.mock("./admin/cache", async () => { const { Router } = await import("express"); const r = Router(); r.use((_req, res) => res.json({ mounted: true })); return { default: r }; });
vi.mock("./admin/test", async () => { const { Router } = await import("express"); const r = Router(); r.use((_req, res) => res.json({ mounted: true })); return { default: r }; });
vi.mock("./metrics", async () => { const { Router } = await import("express"); const r = Router(); r.use((_req, res) => res.json({ mounted: true })); return { default: r }; });
vi.mock("./waitlist", async () => { const { Router } = await import("express"); const r = Router(); r.use((_req, res) => res.json({ mounted: true })); return { default: r }; });

import { registerRoutes } from "./index";

const EXPECTED_MOUNTS = [
  "/docs",
  "/metrics",
  "/csp-report",
  "/legal",
  "/config",
  "/auth",
  "/brands",
  "/challenges",
  "/challenge-templates",
  "/sessions",
  "/upload",
  "/users",
  "/api/users",
  "/leaderboard",
  "/webhooks",
  "/leagues",
  "/admin/config",
  "/admin/users",
  "/admin/fraud-flags",
  "/admin/challenges",
  "/admin/cache",
  "/admin/escrow",
  "/admin/audit-log",
  "/admin/payouts",
  "/admin/stats",
  "/admin/queue-stats",
  "/admin/referrals",
  "/admin/waitlist",
  "/admin/test",
  "/admin",
  "/me/delete-account",
  "/me/export",
  "/waitlist",
];

const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");

function sourceMounts(): string[] {
  return Array.from(source.matchAll(/app\.use\("([^"]+)"/g), (match) => match[1]);
}

function createApp() {
  const app = express();
  registerRoutes(app);
  return app;
}

describe("registerRoutes mount regression guard", () => {
  it("fails when a router is added to index.ts without a matching assertion", () => {
    // If this fails, add the new prefix to EXPECTED_MOUNTS and the probe list.
    expect(sourceMounts()).toEqual(EXPECTED_MOUNTS);
  });

  it("documents why /docs is mounted first", () => {
    expect(source).toMatch(/Mounted first so it can't\s+\/\/\s+be accidentally shadowed/);
    const mounts = sourceMounts();
    expect(mounts.indexOf("/docs")).toBe(0);
    expect(mounts.indexOf("/docs")).toBeLessThan(mounts.indexOf("/metrics"));
  });

  it.each(EXPECTED_MOUNTS)("mounts %s so the router handles requests instead of the app 404", async (prefix) => {
    const res = await request(createApp()).get(prefix);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ mounted: true });
  });

  it("does not treat an unmounted prefix as reachable", async () => {
    const res = await request(createApp()).get("/not-a-real-router");

    expect(res.status).toBe(404);
  });
});
