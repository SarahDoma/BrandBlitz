import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ query: vi.fn() }));

vi.mock("../db/index", () => ({ query: mocks.query }));
vi.mock("../lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { sendWebhookRequestWithRetry } from "./brand-webhooks";

// HMAC-SHA256 of the payload below under the secret below, computed independently
// of the implementation. The signature must stay byte-for-byte identical (#1486).
const SECRET = "whsec_test_secret"; // gitleaks:allow
const PAYLOAD = '{"event":"challenge.completed","id":1}';
const EXPECTED_SIGNATURE =
  "sha256=eb888cc65a5c51be58399f64a8cc31f6c86c5ddc0fa5d7777d24ed14ef1c96ba";

describe("brand webhook signature (#1486)", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.query.mockResolvedValue({ rows: [] });
    fetchMock.mockResolvedValue({ ok: true, status: 200, text: async () => "ok" });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => vi.unstubAllGlobals());

  it("signs the exact payload with HMAC-SHA256 as before", async () => {
    await sendWebhookRequestWithRetry("d1", "https://hooks.test/x", SECRET, "challenge.completed", PAYLOAD);
    const [, init] = fetchMock.mock.calls[0];
    expect(init.headers["X-BrandBlitz-Signature"]).toBe(EXPECTED_SIGNATURE);
    expect(init.headers["X-BrandBlitz-Event"]).toBe("challenge.completed");
    expect(init.body).toBe(PAYLOAD);
  });

  it("signs a different payload or secret differently", async () => {
    await sendWebhookRequestWithRetry("d1", "https://hooks.test/x", SECRET, "e", `${PAYLOAD} `);
    await sendWebhookRequestWithRetry("d1", "https://hooks.test/x", "other_secret", "e", PAYLOAD); // gitleaks:allow
    const signatures = fetchMock.mock.calls.map(([, init]) => init.headers["X-BrandBlitz-Signature"]);
    expect(signatures[0]).not.toBe(EXPECTED_SIGNATURE);
    expect(signatures[1]).not.toBe(EXPECTED_SIGNATURE);
    expect(signatures[0]).not.toBe(signatures[1]);
  });

  it("records the delivery as successful", async () => {
    await sendWebhookRequestWithRetry("d1", "https://hooks.test/x", SECRET, "e", PAYLOAD);
    expect(mocks.query).toHaveBeenCalledWith(
      expect.stringContaining("UPDATE brand_webhook_deliveries"),
      expect.arrayContaining([200, "success", "d1"])
    );
  });
});
