import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockUpdatePoolMetrics, mockMetrics, mockContentType } = vi.hoisted(() => ({
  mockUpdatePoolMetrics: vi.fn(),
  mockMetrics: vi.fn(),
  mockContentType: "text/plain; version=0.0.4; charset=utf-8",
}));

vi.mock("../lib/metrics", () => ({
  registry: {
    contentType: mockContentType,
    metrics: mockMetrics,
  },
}));

vi.mock("../db", () => ({
  updatePoolMetrics: mockUpdatePoolMetrics,
}));

import metricsRouter from "./metrics";

const VALID_TOKEN = process.env.METRICS_TOKEN ?? "brandblitz-local-tests-metrics-token";

function createApp() {
  const app = express();
  app.use("/metrics", metricsRouter);
  return app;
}

describe("GET /metrics", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockMetrics.mockResolvedValue(
      "# HELP db_pool_total_connections Current number of connections\n" +
        "db_pool_total_connections 3\n"
    );
  });

  it("returns the Prometheus exposition content type and a metric body", async () => {
    const res = await request(createApp())
      .get("/metrics")
      .set("Authorization", `Bearer ${VALID_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe(mockContentType);
    expect(res.text).toContain("db_pool_total_connections");
    expect(mockUpdatePoolMetrics).toHaveBeenCalledTimes(1);
  });

  it("samples pool metrics once per request", async () => {
    const app = createApp();
    await request(app).get("/metrics").set("Authorization", `Bearer ${VALID_TOKEN}`).expect(200);
    await request(app).get("/metrics").set("Authorization", `Bearer ${VALID_TOKEN}`).expect(200);

    expect(mockUpdatePoolMetrics).toHaveBeenCalledTimes(2);
    expect(mockMetrics).toHaveBeenCalledTimes(2);
  });

  it("rejects unauthenticated scrapes with 401", async () => {
    const res = await request(createApp()).get("/metrics");

    expect(res.status).toBe(401);
    expect(res.body.error).toMatch(/bearer token/i);
    expect(mockUpdatePoolMetrics).not.toHaveBeenCalled();
    expect(mockMetrics).not.toHaveBeenCalled();
  });

  it("rejects a wrong bearer token with 401", async () => {
    const res = await request(createApp())
      .get("/metrics")
      .set("Authorization", "Bearer definitely-not-the-metrics-token");

    expect(res.status).toBe(401);
    expect(mockUpdatePoolMetrics).not.toHaveBeenCalled();
  });
});
