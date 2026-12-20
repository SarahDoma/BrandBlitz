import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findUserById: vi.fn(),
  getCurrentLegalDocument: vi.fn(),
  findUserLegalAcceptance: vi.fn(),
  duplicateChallenge: vi.fn(),
  transaction: vi.fn(),
}));

const userId = "11111111-1111-4111-8111-111111111111";
const challengeId = "22222222-2222-4222-8222-222222222222";

vi.mock("../middleware/authenticate", () => ({
  authenticate: (req: any, _res: any, next: any) => {
    req.user = { sub: userId, email: "brand@example.com", role: "user" };
    next();
  },
}));
vi.mock("../db/queries/users", () => ({ findUserById: mocks.findUserById }));
vi.mock("../db/queries/legal", () => ({
  getCurrentLegalDocument: mocks.getCurrentLegalDocument,
  findUserLegalAcceptance: mocks.findUserLegalAcceptance,
}));
vi.mock("../db/queries/challenge-duplication", () => ({
  duplicateChallenge: mocks.duplicateChallenge,
}));
vi.mock("../db/transaction", () => ({ transaction: mocks.transaction }));
vi.mock("../lib/config", () => ({ config: { HOT_WALLET_PUBLIC_KEY: "GHOT" } }));

import { errorHandler } from "../middleware/error";
import router from "./challenge-management";

function createApp() {
  const app = express();
  app.use(express.json());
  app.use("/challenges", router);
  app.use(errorHandler);
  return app;
}

const activeUser = { id: userId, status: "active", suspended_at: null };
const suspendedUser = { id: userId, status: "suspended", suspended_at: null };
const validDraftBody = {
  startsAt: new Date(Date.now() + 2 * 3600_000).toISOString(),
  endsAt: new Date(Date.now() + 6 * 3600_000).toISOString(),
};

describe("challenge duplicate and publish-draft guards (#1485)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findUserById.mockResolvedValue(activeUser);
    mocks.getCurrentLegalDocument.mockResolvedValue({ version: "2.0" });
    mocks.findUserLegalAcceptance.mockResolvedValue({ id: "accepted" });
    mocks.duplicateChallenge.mockResolvedValue({ id: "copy" });
  });

  describe("POST /challenges/:id/duplicate", () => {
    it("rejects a suspended account", async () => {
      mocks.findUserById.mockResolvedValue(suspendedUser);
      const res = await request(createApp()).post(`/challenges/${challengeId}/duplicate`).expect(403);
      expect(res.body.code).toBe("ACCOUNT_SUSPENDED");
      expect(mocks.duplicateChallenge).not.toHaveBeenCalled();
    });

    it("rejects an account that has not accepted the current terms", async () => {
      mocks.findUserLegalAcceptance.mockResolvedValue(null);
      const res = await request(createApp()).post(`/challenges/${challengeId}/duplicate`).expect(403);
      expect(res.body.code).toBe("TOS_NOT_ACCEPTED");
      expect(mocks.duplicateChallenge).not.toHaveBeenCalled();
    });

    it("duplicates for an active account with current terms", async () => {
      const res = await request(createApp()).post(`/challenges/${challengeId}/duplicate`).expect(201);
      expect(res.body.challenge.id).toBe("copy");
      expect(mocks.duplicateChallenge).toHaveBeenCalledWith(challengeId, userId);
    });
  });

  describe("POST /challenges/:id/publish-draft", () => {
    it("rejects a suspended account before touching the database", async () => {
      mocks.findUserById.mockResolvedValue(suspendedUser);
      const res = await request(createApp())
        .post(`/challenges/${challengeId}/publish-draft`)
        .send(validDraftBody)
        .expect(403);
      expect(res.body.code).toBe("ACCOUNT_SUSPENDED");
      expect(mocks.transaction).not.toHaveBeenCalled();
    });

    it("still rejects an account with stale terms", async () => {
      mocks.findUserLegalAcceptance.mockResolvedValue(null);
      const res = await request(createApp())
        .post(`/challenges/${challengeId}/publish-draft`)
        .send(validDraftBody)
        .expect(403);
      expect(res.body.code).toBe("TOS_NOT_ACCEPTED");
      expect(mocks.transaction).not.toHaveBeenCalled();
    });

    it("lets an active account with current terms reach the publish logic", async () => {
      mocks.transaction.mockResolvedValue({
        id: challengeId,
        deposit_memo: "memo",
        pool_amount_usdc: "100.0000000",
      });
      const res = await request(createApp())
        .post(`/challenges/${challengeId}/publish-draft`)
        .send(validDraftBody)
        .expect(200);
      expect(res.body.depositInstructions.memo).toBe("memo");
    });
  });
});
