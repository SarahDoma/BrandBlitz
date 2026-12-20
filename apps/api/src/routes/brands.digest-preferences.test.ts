import { describe, expect, it, vi, beforeEach } from "vitest";
import request from "supertest";
import express from "express";

const {
  mockGetBrandById,
  mockGetBrandMemberRole,
  mockGetBrandDigestPreferences,
  mockUpsertBrandDigestPreferences,
} = vi.hoisted(() => ({
  mockGetBrandById: vi.fn(),
  mockGetBrandMemberRole: vi.fn(),
  mockGetBrandDigestPreferences: vi.fn(),
  mockUpsertBrandDigestPreferences: vi.fn(),
}));

vi.mock("../db/queries/brands", () => ({
  getBrandById: mockGetBrandById,
  toBrandApi: (b: any) => b,
}));

vi.mock("../db/queries/brand-members", () => ({
  getBrandMemberRole: mockGetBrandMemberRole,
  hasRequiredBrandRole: (role: any, required: any) => {
    const H: Record<string, number> = { owner: 3, editor: 2, viewer: 1 };
    return (H[role] ?? 0) >= (H[required] ?? 0);
  },
  getBrandMembers: vi.fn(),
  addBrandMember: vi.fn(),
  removeBrandMember: vi.fn(),
}));

vi.mock("../db/queries/digest-preferences", () => ({
  DEFAULT_DIGEST_PREFERENCES: { enabled: false, frequency: "weekly" },
  getBrandDigestPreferences: mockGetBrandDigestPreferences,
  upsertBrandDigestPreferences: mockUpsertBrandDigestPreferences,
}));

vi.mock("../db/queries/users", () => ({
  findUserByEmail: vi.fn(),
}));

vi.mock("../services/budget-alerts", () => ({
  checkBrandBudgetThreshold: vi.fn(),
}));

vi.mock("../middleware/authenticate", () => ({
  authenticate: (req: any, res: any, next: any) => {
    const auth = req.headers.authorization;
    if (!auth) return res.status(401).json({ error: "Unauthorized" });
    if (auth.includes("owner")) req.user = { sub: "user-owner", email: "owner@brand.com" };
    else if (auth.includes("editor")) req.user = { sub: "user-editor", email: "editor@brand.com" };
    else if (auth.includes("viewer")) req.user = { sub: "user-viewer", email: "viewer@brand.com" };
    else req.user = { sub: "user-stranger", email: "stranger@other.com" };
    next();
  },
  optionalAuth: (req: any, _res: any, next: any) => next(),
}));

import brandsRouter from "./brands";
import { errorHandler } from "../middleware/error";

const app = express();
app.use(express.json());
app.use("/brands", brandsRouter);
app.use(errorHandler);

describe("Brand digest preferences API (#1479)", () => {
  const brandId = "b1111111-1111-1111-1111-111111111111";

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetBrandById.mockResolvedValue({
      id: brandId,
      owner_user_id: "user-owner",
      name: "Acme Corp",
      deleted_at: null,
    });
    mockGetBrandMemberRole.mockImplementation(async (_bId: string, uId: string) => {
      if (uId === "user-owner") return "owner";
      if (uId === "user-editor") return "editor";
      if (uId === "user-viewer") return "viewer";
      return null;
    });
  });

  it("returns stored preferences for a brand member", async () => {
    mockGetBrandDigestPreferences.mockResolvedValue({
      brand_id: brandId,
      enabled: true,
      frequency: "daily",
    });

    const res = await request(app)
      .get(`/brands/${brandId}/digest-preferences`)
      .set("Authorization", "Bearer viewer");

    expect(res.status).toBe(200);
    expect(res.body.preferences).toEqual({ enabled: true, frequency: "daily" });
    expect(mockGetBrandDigestPreferences).toHaveBeenCalledWith(brandId);
  });

  it("returns defaults when no preferences row exists", async () => {
    mockGetBrandDigestPreferences.mockResolvedValue(null);

    const res = await request(app)
      .get(`/brands/${brandId}/digest-preferences`)
      .set("Authorization", "Bearer viewer");

    expect(res.status).toBe(200);
    expect(res.body.preferences).toEqual({ enabled: false, frequency: "weekly" });
  });

  it("forbids non-members from reading preferences", async () => {
    const res = await request(app)
      .get(`/brands/${brandId}/digest-preferences`)
      .set("Authorization", "Bearer stranger");

    expect(res.status).toBe(403);
    expect(mockGetBrandDigestPreferences).not.toHaveBeenCalled();
  });

  it("allows an editor to save valid preferences", async () => {
    mockUpsertBrandDigestPreferences.mockResolvedValue({
      brand_id: brandId,
      enabled: true,
      frequency: "monthly",
    });

    const res = await request(app)
      .put(`/brands/${brandId}/digest-preferences`)
      .set("Authorization", "Bearer editor")
      .send({ enabled: true, frequency: "monthly" });

    expect(res.status).toBe(200);
    expect(res.body.preferences).toEqual({ enabled: true, frequency: "monthly" });
    expect(mockUpsertBrandDigestPreferences).toHaveBeenCalledWith(brandId, {
      enabled: true,
      frequency: "monthly",
    });
  });

  it("forbids a viewer from saving preferences", async () => {
    const res = await request(app)
      .put(`/brands/${brandId}/digest-preferences`)
      .set("Authorization", "Bearer viewer")
      .send({ enabled: true, frequency: "weekly" });

    expect(res.status).toBe(403);
    expect(mockUpsertBrandDigestPreferences).not.toHaveBeenCalled();
  });

  it("rejects an invalid frequency with 400", async () => {
    const res = await request(app)
      .put(`/brands/${brandId}/digest-preferences`)
      .set("Authorization", "Bearer owner")
      .send({ enabled: true, frequency: "hourly" });

    expect(res.status).toBe(400);
    expect(mockUpsertBrandDigestPreferences).not.toHaveBeenCalled();
  });
});
