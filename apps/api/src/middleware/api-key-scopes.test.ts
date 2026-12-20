import { describe, expect, it } from "vitest";
import {
  API_KEY_SCOPES,
  knownScopes,
  requiredScopeFor,
  scopesAllowPath,
} from "./api-key-scopes";

describe("API key scopes (#1480)", () => {
  it("defines read:stats", () => {
    expect(API_KEY_SCOPES).toContain("read:stats");
  });

  it.each([
    "/api/v1/challenges/abc/stats",
    "/challenges/abc/stats/",
    "/brands/b1/analytics",
    "/users/me/referrals/stats",
  ])("maps %s to read:stats", (path) => {
    expect(requiredScopeFor(path)).toBe("read:stats");
    expect(scopesAllowPath(["read:stats"], path)).toBe(true);
  });

  it.each([
    "/users/me",
    "/users/me/api-keys",
    "/challenges/abc",
    "/challenges/abc/stats/extra",
    "/admin/stats",
    "/wallet/balance",
  ])("does not let a read:stats key reach %s", (path) => {
    expect(requiredScopeFor(path)).toBeNull();
    expect(scopesAllowPath(["read:stats"], path)).toBe(false);
  });

  it("grants nothing for missing, empty or unknown scopes", () => {
    const path = "/users/me/referrals/stats";
    expect(scopesAllowPath([], path)).toBe(false);
    expect(scopesAllowPath(null, path)).toBe(false);
    expect(scopesAllowPath(undefined, path)).toBe(false);
    expect(scopesAllowPath(["write:everything", "admin"], path)).toBe(false);
    expect(knownScopes(["read:stats", "admin"])).toEqual(["read:stats"]);
  });
});
