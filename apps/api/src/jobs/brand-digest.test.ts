import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ query: vi.fn() }));

vi.mock("../db/index", () => ({ query: mocks.query }));
vi.mock("../lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { processBrandDigests, renderDigestText } from "./brand-digest";
import {
  HttpMailTransport,
  MailDeliveryError,
  MailNotConfiguredError,
  getMailTransport,
  setMailTransport,
  type MailMessage,
} from "../services/mail";

const digestRow = {
  brand_id: "brand-1",
  brand_name: "Acme",
  email: "team@acme.test",
  active_challenges: 2,
  total_plays: 10,
  completed_plays: 5,
  total_spend_usdc: "42.5",
  top_challenge_name: "Spring quiz",
  top_challenge_plays: 7,
};

/** Routes the job's queries; `due` is what the preferences query returns. */
function installDb(
  due: { brand_id: string; frequency: string }[],
  row: unknown = digestRow,
  onUpdate: () => void = () => undefined
) {
  const updates: unknown[][] = [];
  mocks.query.mockImplementation(async (sql: string, params?: unknown[]) => {
    if (sql.includes("FROM brand_digest_preferences")) return { rows: due };
    if (sql.includes("FROM brands b")) return { rows: row ? [row] : [] };
    if (sql.includes("UPDATE brand_digest_preferences")) {
      updates.push(params ?? []);
      onUpdate();
      return { rows: [] };
    }
    return { rows: [] };
  });
  return updates;
}

describe("brand digest delivery (#1480)", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => setMailTransport(null));

  it("sends through the transport and marks last_sent_at only afterwards", async () => {
    const sent: MailMessage[] = [];
    const order: string[] = [];
    setMailTransport({
      send: async (message) => {
        order.push("send");
        sent.push(message);
      },
    });
    const updates = installDb([{ brand_id: "brand-1", frequency: "weekly" }], digestRow, () =>
      order.push("update")
    );

    const result = await processBrandDigests("weekly");

    expect(result).toEqual({ processed: 1, sent: 1, errors: 0 });
    expect(order).toEqual(["send", "update"]);
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe("team@acme.test");
    expect(sent[0].subject).toContain("weekly");
    expect(sent[0].text).toContain("Total plays: 10");
    expect(updates).toEqual([["brand-1"]]);
  });

  it("leaves last_sent_at unchanged when the provider fails", async () => {
    setMailTransport({
      send: async () => {
        throw new MailDeliveryError(503);
      },
    });
    const updates = installDb([{ brand_id: "brand-1", frequency: "daily" }]);
    const result = await processBrandDigests("daily");
    expect(result).toEqual({ processed: 1, sent: 0, errors: 1 });
    expect(updates).toHaveLength(0);
  });

  it("fails without marking anything sent when no transport is configured", async () => {
    delete process.env.MAIL_API_URL;
    delete process.env.MAIL_API_KEY;
    delete process.env.MAIL_FROM;
    const updates = installDb([{ brand_id: "brand-1", frequency: "daily" }]);
    const result = await processBrandDigests("daily");
    expect(result.errors).toBe(1);
    expect(result.sent).toBe(0);
    expect(updates).toHaveLength(0);
    expect(() => getMailTransport()).toThrow(MailNotConfiguredError);
  });

  it("is idempotent across retries: a failed send is retried, a sent one is not repeated", async () => {
    const sent: MailMessage[] = [];
    let fail = true;
    setMailTransport({
      send: async (message) => {
        if (fail) throw new MailDeliveryError(500);
        sent.push(message);
      },
    });
    const updates = installDb([{ brand_id: "brand-1", frequency: "daily" }]);

    expect((await processBrandDigests("daily")).errors).toBe(1);
    fail = false;
    expect((await processBrandDigests("daily")).sent).toBe(1);
    expect(updates).toHaveLength(1);
    expect(sent).toHaveLength(1);

    // After the successful send the brand is inside its cooldown, so it is not selected.
    installDb([]);
    expect(await processBrandDigests("daily")).toEqual({ processed: 0, sent: 0, errors: 0 });
    expect(sent).toHaveLength(1);
  });

  it("skips a brand without data or an email address", async () => {
    const sent: MailMessage[] = [];
    setMailTransport({ send: async (message) => void sent.push(message) });
    const updates = installDb([{ brand_id: "brand-1", frequency: "daily" }], null);
    const result = await processBrandDigests("daily");
    expect(result).toEqual({ processed: 1, sent: 0, errors: 0 });
    expect(sent).toHaveLength(0);
    expect(updates).toHaveLength(0);
  });

  it("continues with the next brand after one fails", async () => {
    setMailTransport({
      send: async (message) => {
        if (message.to === "bad@acme.test") throw new MailDeliveryError(500);
      },
    });
    const updates: unknown[][] = [];
    mocks.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes("FROM brand_digest_preferences")) {
        return {
          rows: [
            { brand_id: "bad", frequency: "daily" },
            { brand_id: "good", frequency: "daily" },
          ],
        };
      }
      if (sql.includes("FROM brands b")) {
        const id = params?.[0];
        return {
          rows: [{ ...digestRow, brand_id: id, email: id === "bad" ? "bad@acme.test" : "good@acme.test" }],
        };
      }
      if (sql.includes("UPDATE")) updates.push(params ?? []);
      return { rows: [] };
    });
    const result = await processBrandDigests("daily");
    expect(result).toEqual({ processed: 2, sent: 1, errors: 1 });
    expect(updates).toEqual([["good"]]);
  });
});

describe("renderDigestText", () => {
  it("lists the metrics and the top challenge", () => {
    const text = renderDigestText(
      {
        brandId: "b",
        brandName: "Acme",
        email: "a@b.test",
        activeChallenges: 1,
        totalPlays: 4,
        completionRate: 50,
        totalSpendUsdc: "3",
        topPerformingChallenge: { name: "Quiz", plays: 4 },
      },
      "daily"
    );
    expect(text).toContain("Completion rate: 50%");
    expect(text).toContain("Top challenge: Quiz (4 plays)");
  });
});

describe("HttpMailTransport", () => {
  const message = { to: "a@b.test", subject: "Hi", text: "Body" };

  it("posts the message and resolves when the provider accepts it", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: true, status: 202 });
    await new HttpMailTransport("https://mail.test/send", "key", "noreply@x.test", fetchImpl as never).send(message);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("https://mail.test/send");
    expect(JSON.parse(init.body)).toEqual({ from: "noreply@x.test", ...message });
    expect(init.headers.Authorization).toBe("Bearer key");
  });

  it("rejects with the provider status when the message is not accepted", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 429 });
    await expect(
      new HttpMailTransport("https://mail.test/send", "key", "noreply@x.test", fetchImpl as never).send(message)
    ).rejects.toMatchObject({ status: 429 });
  });
});
