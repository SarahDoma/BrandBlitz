import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockLoadAllRouteSchemas, mockGenerateDocument, mockRegisterComponent } = vi.hoisted(() => ({
  mockLoadAllRouteSchemas: vi.fn(),
  mockGenerateDocument: vi.fn(),
  mockRegisterComponent: vi.fn(),
}));

vi.mock("@/lib/openapi-registry", () => ({
  registry: {
    definitions: [],
    registerComponent: mockRegisterComponent,
  },
  loadAllRouteSchemas: mockLoadAllRouteSchemas,
}));

vi.mock("@asteasolutions/zod-to-openapi", () => ({
  OpenApiGeneratorV31: class {
    generateDocument(config: unknown) {
      return mockGenerateDocument(config);
    }
  },
}));

import { errorHandler } from "../middleware/error";

async function createApp() {
  vi.resetModules();
  const { default: docsRouter } = await import("./docs");
  const app = express();
  app.use("/docs", docsRouter);
  app.use(errorHandler);
  return app;
}

describe("GET /docs/openapi.json", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLoadAllRouteSchemas.mockResolvedValue(undefined);
    mockGenerateDocument.mockImplementation((config: { openapi: string; info: unknown }) => ({
      ...config,
      paths: {},
    }));
  });

  it("returns 200 with the generated OpenAPI 3.1.0 JSON document", async () => {
    const app = await createApp();

    const res = await request(app).get("/docs/openapi.json");

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/application\/json/);
    expect(res.body.openapi).toBe("3.1.0");
    expect(res.body.info.title).toBe("BrandBlitz API");
    expect(mockLoadAllRouteSchemas).toHaveBeenCalledTimes(1);
    expect(mockRegisterComponent).toHaveBeenCalledWith("securitySchemes", "bearerAuth", {
      type: "http",
      scheme: "bearer",
      bearerFormat: "JWT",
    });
  });

  it("reuses the cached document on a second request", async () => {
    const app = await createApp();

    const first = await request(app).get("/docs/openapi.json");
    const second = await request(app).get("/docs/openapi.json");

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect(mockLoadAllRouteSchemas).toHaveBeenCalledTimes(1);
    expect(mockGenerateDocument).toHaveBeenCalledTimes(1);
  });

  it("passes a buildDocument failure to next(err) instead of crashing", async () => {
    mockLoadAllRouteSchemas.mockRejectedValueOnce(new Error("schema load failed"));
    const app = await createApp();

    const res = await request(app).get("/docs/openapi.json");

    expect(res.status).toBe(500);
    expect(res.body.error).toBeDefined();
    expect(mockGenerateDocument).not.toHaveBeenCalled();
  });
});

describe("GET /docs HTML viewer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLoadAllRouteSchemas.mockResolvedValue(undefined);
    mockGenerateDocument.mockImplementation((config: { openapi: string; info: unknown }) => ({
      ...config,
      paths: {},
    }));
  });

  it("returns 200 HTML with the Scalar script and data-url", async () => {
    const app = await createApp();

    const res = await request(app).get("/docs");

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/text\/html/);
    expect(res.text).toContain('id="api-reference"');
    expect(res.text).toContain("data-url=\"/docs/openapi.json\"");
    expect(res.text).toContain("https://cdn.jsdelivr.net/npm/@scalar/api-reference");
    expect(mockLoadAllRouteSchemas).toHaveBeenCalledTimes(1);
  });

  it("sends next(err) when buildDocument rejects", async () => {
    mockLoadAllRouteSchemas.mockRejectedValueOnce(new Error("registry unavailable"));
    const app = await createApp();

    const res = await request(app).get("/docs");

    expect(res.status).toBe(500);
    expect(res.body.error).toBeDefined();
    expect(res.text).not.toContain("api-reference");
  });
});
