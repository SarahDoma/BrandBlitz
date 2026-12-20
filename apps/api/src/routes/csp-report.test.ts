import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockWarn, mockCaptureMessage } = vi.hoisted(() => ({
  mockWarn: vi.fn(),
  mockCaptureMessage: vi.fn(),
}));

vi.mock("../lib/logger", () => ({
  logger: { warn: mockWarn, info: vi.fn(), error: vi.fn() },
}));

vi.mock("../lib/sentry", () => ({
  captureMessage: mockCaptureMessage,
}));

import cspReportRouter from "./csp-report";

function createApp() {
  const app = express();
  app.use(express.json());
  app.use("/csp-report", cspReportRouter);
  return app;
}

describe("POST /csp-report validation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns 400 when the csp-report key is missing", async () => {
    const res = await request(createApp()).post("/csp-report").send({});

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "Missing or invalid csp-report body" });
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it("returns 400 when a csp-report field has the wrong type", async () => {
    const res = await request(createApp())
      .post("/csp-report")
      .send({ "csp-report": { "line-number": "not-a-number" } });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Missing or invalid csp-report body/);
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it("rejects extra unknown top-level keys through the strict schema", async () => {
    const res = await request(createApp())
      .post("/csp-report")
      .send({
        "csp-report": { "document-uri": "https://brandblitz.app/" },
        unexpected: "extra",
      });

    expect(res.status).toBe(400);
    expect(mockWarn).not.toHaveBeenCalled();
  });
});

describe("POST /csp-report success path", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCaptureMessage.mockResolvedValue(undefined);
  });

  it("returns 204 with an empty body and logs the violation fields", async () => {
    const report = {
      "document-uri": "https://brandblitz.app/challenges/1",
      referrer: "https://brandblitz.app/",
      "blocked-uri": "https://evil.example/script.js",
      "violated-directive": "script-src 'self'",
      "effective-directive": "script-src",
      "original-policy": "script-src 'self'",
      disposition: "enforce",
      "source-file": "https://brandblitz.app/app.js",
      "line-number": 12,
      "column-number": 4,
      "status-code": 200,
    };

    const res = await request(createApp())
      .post("/csp-report")
      .send({ "csp-report": report });

    expect(res.status).toBe(204);
    expect(res.text).toBe("");
    expect(mockWarn).toHaveBeenCalledTimes(1);
    expect(mockWarn).toHaveBeenCalledWith(
      "CSP violation detected",
      expect.objectContaining({
        documentUri: report["document-uri"],
        violatedDirective: report["violated-directive"],
        effectiveDirective: report["effective-directive"],
        originalPolicy: report["original-policy"],
        blockedUri: report["blocked-uri"],
        sourceFile: report["source-file"],
        lineNumber: 12,
        columnNumber: 4,
        statusCode: 200,
        disposition: "enforce",
      })
    );
    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
  });

  it("defaults disposition to report-only when it is omitted", async () => {
    const res = await request(createApp())
      .post("/csp-report")
      .send({
        "csp-report": {
          "document-uri": "https://brandblitz.app/",
          "blocked-uri": "https://cdn.example/img.png",
          "violated-directive": "img-src 'self'",
        },
      });

    expect(res.status).toBe(204);
    expect(mockWarn).toHaveBeenCalledWith(
      "CSP violation detected",
      expect.objectContaining({ disposition: "report-only" })
    );
    // Non-script violations stay out of Sentry.
    expect(mockCaptureMessage).not.toHaveBeenCalled();
  });

  it("accepts a minimal empty csp-report object", async () => {
    const res = await request(createApp()).post("/csp-report").send({ "csp-report": {} });

    expect(res.status).toBe(204);
    expect(mockWarn).toHaveBeenCalledWith(
      "CSP violation detected",
      expect.objectContaining({ disposition: "report-only" })
    );
  });
});
