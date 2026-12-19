/**
 * Tests for the admin bootstrap block inside start() — issue #684.
 *
 * We mock every external dependency of start() so we can call it directly
 * without spinning up a real server, database, or Redis connection.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

// ── Hoisted mocks ──────────────────────────────────────────────────────────
const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  connectDb: vi.fn().mockResolvedValue(undefined),
  closeDb: vi.fn().mockResolvedValue(undefined),
  connectRedis: vi.fn().mockResolvedValue(undefined),
  redisDisconnect: vi.fn().mockResolvedValue(undefined),
  payoutQueueClose: vi.fn().mockResolvedValue(undefined),
  leagueQueueClose: vi.fn().mockResolvedValue(undefined),
  leaderboardRefreshQueueClose: vi.fn().mockResolvedValue(undefined),
  resetChatRooms: vi.fn(),
  handleChatUpgrade: vi.fn(),
  loggerInfo: vi.fn(),
  loggerError: vi.fn(),
  loggerWarn: vi.fn(),
}));

// ── External dependency mocks ──────────────────────────────────────────────

vi.mock("./db", () => ({
  connectDb: mocks.connectDb,
  closeDb: mocks.closeDb,
  query: mocks.query,
  updatePoolMetrics: vi.fn(),
  pool: { totalCount: 0, idleCount: 0, waitingCount: 0 },
}));

vi.mock("./lib/redis", () => ({
  connectRedis: mocks.connectRedis,
  redis: { disconnect: mocks.redisDisconnect },
}));

vi.mock("./queues/payout.queue", () => ({
  payoutQueue: { close: mocks.payoutQueueClose },
}));

vi.mock("./queues/league.queue", () => ({
  leagueQueue: { close: mocks.leagueQueueClose },
}));

vi.mock("./queues/leaderboard-refresh.queue", () => ({
  leaderboardRefreshQueue: { close: mocks.leaderboardRefreshQueueClose },
}));

vi.mock("./routes/challenges.chat", () => ({
  handleChatUpgrade: mocks.handleChatUpgrade,
  resetChatRooms: mocks.resetChatRooms,
}));

vi.mock("./lib/sentry", () => ({
  initSentry: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@brandblitz/stellar", () => ({
  setLogger: vi.fn(),
}));

vi.mock("./lib/logger", () => ({
  logger: {
    info: mocks.loggerInfo,
    error: mocks.loggerError,
    warn: mocks.loggerWarn,
  },
}));

vi.mock("./routes", () => ({ registerRoutes: vi.fn() }));
vi.mock("./routes/health", () => ({ default: vi.fn((req: any, res: any, next: any) => next()) }));
vi.mock("./middleware/error", () => ({
  errorHandler: vi.fn((err: any, req: any, res: any, next: any) => next()),
}));
vi.mock("./middleware/referral-attribution", () => ({
  referralAttributionMiddleware: vi.fn((req: any, res: any, next: any) => next()),
}));
vi.mock("./middleware/rate-limit", () => ({
  apiLimiter: vi.fn((req: any, res: any, next: any) => next()),
  bulkActionLimiter: vi.fn((req: any, res: any, next: any) => next()),
}));
vi.mock("./middleware/require-https", () => ({
  requireHttps: vi.fn((req: any, res: any, next: any) => next()),
}));
vi.mock("./middleware/require-json-content-type", () => ({
  requireJsonContentType: vi.fn((req: any, res: any, next: any) => next()),
}));
vi.mock("./middleware/request-id", () => ({
  requestId: vi.fn((req: any, res: any, next: any) => next()),
}));
vi.mock("@brandblitz/config", () => ({
  PERMISSIONS_POLICY_HEADER: "permissions-policy",
}));

// ── Config — overridden per test via the getter ───────────────────────────
let bootstrapEmail: string | undefined = undefined;

vi.mock("./lib/config", () => ({
  get config() {
    return {
      NODE_ENV: "test",
      PORT: 0,
      ADMIN_BOOTSTRAP_EMAIL: bootstrapEmail,
      LOG_LEVEL: "error",
      DB_POOL_MAX: 5,
      DB_SLOW_QUERY_MS: 1000,
      REFERRER_POLICY: "no-referrer",
      S3_PUBLIC_URL: "https://s3.example.com",
    };
  },
}));

// Stub Express so app.listen() never binds a real socket.
// The returned fake server must expose `.on()` for the upgrade handler wiring.
vi.mock("express", async (importOriginal) => {
  const actual = await importOriginal<typeof import("express")>();
  const original = actual.default;
  const patched = (...args: Parameters<typeof original>) => {
    const app = original(...args);
    app.listen = vi.fn().mockImplementation((_port: number, cb?: () => void) => {
      cb?.();
      return { on: vi.fn(), close: vi.fn() };
    }) as any;
    return app;
  };
  // Preserve static properties (Router, json, etc.)
  Object.assign(patched, original);
  return { ...actual, default: patched };
});

// ── Import subject under test ──────────────────────────────────────────────
// Dynamic import runs after all vi.mock() hoisting so the module resolves our
// stubs instead of the real implementations.
const { start } = await import("./index");

// ── Tests ──────────────────────────────────────────────────────────────────

describe("start() admin bootstrap — audit_log", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    bootstrapEmail = undefined;
  });

  it("inserts an audit_log row when the bootstrap grant changes a row", async () => {
    bootstrapEmail = "bootstrap@example.com";

    // First query: UPDATE returns the granted user.
    // Second query: INSERT INTO audit_log.
    mocks.query
      .mockResolvedValueOnce({
        rows: [{ id: "aabbccdd-0000-4000-8000-000000000001", email: "bootstrap@example.com" }],
        rowCount: 1,
      })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 });

    await start();

    const auditCall = mocks.query.mock.calls.find(
      (call) => typeof call[0] === "string" && call[0].includes("audit_log")
    );
    expect(auditCall, "expected an audit_log INSERT but none was made").toBeDefined();

    const [sql, params] = auditCall!;
    expect(sql).toMatch(/INSERT INTO audit_log/);
    expect(sql).toMatch(/admin_bootstrap_grant/);
    // actor_id must be NULL (system-initiated, no human actor).
    expect(params[0]).toBeNull();
    // entity_key must be the user's id.
    expect(params[1]).toBe("aabbccdd-0000-4000-8000-000000000001");
    // after JSONB must include the email and a timestamp.
    const after = JSON.parse(params[2] as string);
    expect(after.email).toBe("bootstrap@example.com");
    expect(after.grantedAt).toBeDefined();
  });

  it("logs the grant via the structured logger", async () => {
    bootstrapEmail = "bootstrap@example.com";

    mocks.query
      .mockResolvedValueOnce({
        rows: [{ id: "aabbccdd-0000-4000-8000-000000000001", email: "bootstrap@example.com" }],
        rowCount: 1,
      })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 });

    await start();

    expect(mocks.loggerInfo).toHaveBeenCalledWith(
      "Admin bootstrap: role granted",
      expect.objectContaining({
        userId: "aabbccdd-0000-4000-8000-000000000001",
        email: "bootstrap@example.com",
      })
    );
  });

  it("does NOT write an audit_log row on subsequent restarts when already admin", async () => {
    bootstrapEmail = "already-admin@example.com";

    // UPDATE matches no rows — user was already admin or doesn't exist.
    mocks.query.mockResolvedValueOnce({ rows: [], rowCount: 0 });

    await start();

    const auditCall = mocks.query.mock.calls.find(
      (call) => typeof call[0] === "string" && call[0].includes("audit_log")
    );
    expect(auditCall).toBeUndefined();
  });

  it("does not query the database at all when ADMIN_BOOTSTRAP_EMAIL is unset", async () => {
    bootstrapEmail = undefined;

    await start();

    expect(mocks.query).not.toHaveBeenCalled();
  });
});
