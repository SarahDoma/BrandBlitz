import crypto from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { authenticateApiKey } from "./api-key-auth";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  redisGet: vi.fn(),
  redisSet: vi.fn(),
  findUserById: vi.fn(),
}));

vi.mock("../db", () => ({ query: mocks.query }));

vi.mock("../lib/redis", () => ({
  redis: {
    get: mocks.redisGet,
    set: mocks.redisSet,
  },
}));

vi.mock("../db/queries/users", () => ({ findUserById: mocks.findUserById }));

vi.mock("../lib/config", () => ({
  config: {
    JWT_ISSUER: "brandblitz-api",
    JWT_AUDIENCE: "brandblitz-client",
  },
}));

vi.mock("./api-key-scopes", () => ({
  scopesAllowPath: () => true,
  requiredScopeFor: () => "read:stats",
}));

function mockReq(apiKey: string) {
  return {
    method: "GET",
    headers: { "x-api-key": apiKey },
    baseUrl: "",
    path: "/stats",
    user: undefined as any,
  };
}

function mockRes() {
  const res: any = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res;
}

describe("authenticateApiKey last_used_at throttling (#1482)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.redisGet.mockResolvedValue(null);
    mocks.redisSet.mockResolvedValue("OK");
    mocks.findUserById.mockResolvedValue({ id: "user-1", status: "active" });
  });

  it("issues one UPDATE across repeated requests within the threshold", async () => {
    const apiKey = "bb_throttle_test_key";
    const hash = crypto.createHash("sha256").update(apiKey).digest("hex");
    const keyRow = {
      id: "key-throttle-1",
      user_id: "user-1",
      name: "test",
      key_prefix: "bb_throttle",
      scopes: ["read:stats"],
      revoked_at: null,
      last_used_at: null,
    };
    const cache = new Map<string, string>();
    mocks.redisGet.mockImplementation(async (k: string) => cache.get(k) ?? null);
    mocks.redisSet.mockImplementation(async (k: string, v: string) => {
      cache.set(k, v);
      return "OK";
    });
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM api_keys")) return { rows: [keyRow] };
      return { rows: [], rowCount: 1 };
    });

    const next = vi.fn();
    for (let i = 0; i < 3; i++) {
      await authenticateApiKey(apiKey, mockReq(apiKey) as any, mockRes(), next);
    }

    expect(next).toHaveBeenCalledTimes(3);
    const updates = mocks.query.mock.calls.filter(([sql]) =>
      String(sql).includes("UPDATE api_keys SET last_used_at")
    );
    expect(updates).toHaveLength(1);
    expect(mocks.query).toHaveBeenCalledWith(expect.stringContaining("FROM api_keys"), [hash]);
  });

  it("still authenticates when the last_used_at update fails", async () => {
    const apiKey = "bb_failure_test_key";
    const keyRow = {
      id: "key-failure-1",
      user_id: "user-1",
      name: "test",
      key_prefix: "bb_failure",
      scopes: ["read:stats"],
      revoked_at: null,
      last_used_at: null,
    };
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM api_keys")) return { rows: [keyRow] };
      throw new Error("write failed");
    });

    const req = mockReq(apiKey);
    const next = vi.fn();
    const handled = await authenticateApiKey(apiKey, req as any, mockRes(), next);

    expect(handled).toBe(true);
    expect(req.user?.sub).toBe("user-1");
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("updates again once the stored last_used_at is older than the threshold", async () => {
    const apiKey = "bb_stale_test_key";
    const stale = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const keyRow = {
      id: "key-stale-1",
      user_id: "user-1",
      name: "test",
      key_prefix: "bb_stale",
      scopes: ["read:stats"],
      revoked_at: null,
      last_used_at: stale,
    };
    mocks.redisGet.mockResolvedValue(JSON.stringify(keyRow));
    mocks.query.mockResolvedValue({ rows: [], rowCount: 1 });

    await authenticateApiKey(apiKey, mockReq(apiKey) as any, mockRes(), vi.fn());

    expect(mocks.query).toHaveBeenCalledWith(
      "UPDATE api_keys SET last_used_at = NOW() WHERE id = $1",
      ["key-stale-1"]
    );
  });
});
