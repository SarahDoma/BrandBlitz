import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getUserStreak: vi.fn(),
  setUserStreak: vi.fn(),
  repairUserStreak: vi.fn(),
  metricsInc: vi.fn(),
  dispatchNotification: vi.fn(),
  isNotificationCategoryEnabled: vi.fn(),
  query: vi.fn(),
}));

vi.mock("../db/queries/users", () => ({
  getUserStreak: mocks.getUserStreak,
  setUserStreak: mocks.setUserStreak,
  repairUserStreak: mocks.repairUserStreak,
  isNotificationCategoryEnabled: mocks.isNotificationCategoryEnabled,
}));

vi.mock("../lib/metrics", () => ({
  metrics: { inc: mocks.metricsInc },
}));

vi.mock("./notifications", () => ({
  dispatchNotification: mocks.dispatchNotification,
}));

vi.mock("../db", () => ({
  query: mocks.query,
}));

import { getStreak, getStreakDetail, repairStreak, updateStreak } from "./streaks";

describe("streaks service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("increments across three consecutive days and emits the 3-day milestone", async () => {
    mocks.getUserStreak.mockResolvedValue({
      id: "user-1",
      streak: 2,
      last_play_day: "2026-05-29",
      streak_repairs_this_month: 0,
      streak_repair_available: false,
    });
    mocks.setUserStreak.mockResolvedValue({
      id: "user-1",
      streak: 3,
      last_play_day: "2026-05-30",
      streak_repairs_this_month: 0,
      streak_repair_available: true,
    });

    const result = await updateStreak("user-1", new Date("2026-05-30T10:00:00Z"));

    expect(result.streak).toBe(3);
    expect(mocks.setUserStreak).toHaveBeenCalledWith({
      userId: "user-1",
      streak: 3,
      lastPlayDay: "2026-05-30",
      repairAvailable: true,
    });
    expect(mocks.metricsInc).toHaveBeenCalledWith("streaks.milestones_reached_total", {
      milestone: "3",
    });
  });

  it("resets the streak after a gap day", async () => {
    mocks.getUserStreak.mockResolvedValue({
      id: "user-1",
      streak: 5,
      last_play_day: "2026-05-27",
      streak_repairs_this_month: 0,
      streak_repair_available: true,
    });
    mocks.setUserStreak.mockResolvedValue({
      id: "user-1",
      streak: 1,
      last_play_day: "2026-05-30",
      streak_repairs_this_month: 0,
      streak_repair_available: false,
    });

    const result = await updateStreak("user-1", new Date("2026-05-30T10:00:00Z"));

    expect(result.streak).toBe(1);
    expect(mocks.setUserStreak).toHaveBeenCalledWith(expect.objectContaining({ streak: 1 }));
  });

  it("repairs a streak when the monthly repair is available", async () => {
    mocks.repairUserStreak.mockResolvedValue({
      id: "user-1",
      streak: 7,
      last_play_day: "2026-05-30",
      streak_repairs_this_month: 1,
      streak_repair_available: false,
    });

    const result = await repairStreak("user-1", new Date("2026-05-30T10:00:00Z"));

    expect(result?.streak).toBe(7);
    expect(result?.repairAvailable).toBe(false);
    expect(mocks.repairUserStreak).toHaveBeenCalledWith("user-1", "2026-05-30");
  });

  it("returns null when the monthly repair limit is reached", async () => {
    mocks.repairUserStreak.mockResolvedValue(null);

    await expect(repairStreak("user-1", new Date("2026-05-30T10:00:00Z"))).resolves.toBeNull();
  });

  it("does not increment when the user already played today (UTC)", async () => {
    mocks.getUserStreak.mockResolvedValue({
      id: "user-1",
      streak: 4,
      last_play_day: "2026-05-30",
      streak_repairs_this_month: 0,
      streak_repair_available: false,
    });

    const result = await updateStreak("user-1", new Date("2026-05-30T23:59:00Z"));

    expect(result.streak).toBe(4);
    expect(mocks.setUserStreak).not.toHaveBeenCalled();
    expect(mocks.metricsInc).not.toHaveBeenCalled();
  });

  it("treats a play just after UTC midnight as a new day, not a same-day replay", async () => {
    mocks.getUserStreak.mockResolvedValue({
      id: "user-1",
      streak: 4,
      last_play_day: "2026-05-29",
      streak_repairs_this_month: 0,
      streak_repair_available: false,
    });
    mocks.setUserStreak.mockResolvedValue({
      id: "user-1",
      streak: 5,
      last_play_day: "2026-05-30",
      streak_repairs_this_month: 0,
      streak_repair_available: true,
    });

    const result = await updateStreak("user-1", new Date("2026-05-30T00:00:30Z"));

    expect(result.streak).toBe(5);
    expect(mocks.setUserStreak).toHaveBeenCalledWith({
      userId: "user-1",
      streak: 5,
      lastPlayDay: "2026-05-30",
      repairAvailable: true,
    });
  });

  it("resets to 1 when the gap since last play exceeds a single day", async () => {
    mocks.getUserStreak.mockResolvedValue({
      id: "user-1",
      streak: 10,
      last_play_day: "2026-05-20",
      streak_repairs_this_month: 0,
      streak_repair_available: true,
    });
    mocks.setUserStreak.mockResolvedValue({
      id: "user-1",
      streak: 1,
      last_play_day: "2026-05-30",
      streak_repairs_this_month: 0,
      streak_repair_available: false,
    });

    const result = await updateStreak("user-1", new Date("2026-05-30T10:00:00Z"));

    expect(result.streak).toBe(1);
    expect(mocks.setUserStreak).toHaveBeenCalledWith(
      expect.objectContaining({ streak: 1, repairAvailable: false })
    );
  });

  it("does not repair a streak once the monthly repair allowance is already used", async () => {
    mocks.repairUserStreak.mockResolvedValue(null);

    const result = await repairStreak("user-1", new Date("2026-05-30T10:00:00Z"));

    expect(result).toBeNull();
    expect(mocks.repairUserStreak).toHaveBeenCalledWith("user-1", "2026-05-30");
  });

  it("formats current streak state", async () => {
    mocks.getUserStreak.mockResolvedValue({
      id: "user-1",
      streak: 5,
      last_play_day: "2026-05-30",
      streak_repairs_this_month: 0,
      streak_repair_available: true,
    });

    const result = await getStreak("user-1", new Date("2026-05-30T10:00:00Z"));

    expect(result).toMatchObject({
      streak: 5,
      lastPlayDay: "2026-05-30",
      repairAvailable: true,
      nextMilestone: 7,
      milestoneJustHit: false,
    });
  });

  // ── Streak-freeze grace period (#743) ────────────────────────────────────

  it("preserves the streak when a user misses exactly STREAK_FREEZE_DAYS (1) day", async () => {
    // Last played 2 days ago (diff = 2 = STREAK_FREEZE_DAYS + 1 → inside freeze window).
    mocks.getUserStreak.mockResolvedValue({
      id: "user-1",
      streak: 7,
      longest_streak: 7,
      last_play_day: "2026-05-28",
      streak_repairs_this_month: 0,
      streak_repair_available: true,
    });
    mocks.setUserStreak.mockResolvedValue({
      id: "user-1",
      streak: 7,
      longest_streak: 7,
      last_play_day: "2026-05-30",
      streak_repairs_this_month: 0,
      streak_repair_available: true,
    });

    const result = await updateStreak("user-1", new Date("2026-05-30T10:00:00Z"));

    // Streak should be PRESERVED at 7, not reset to 1.
    expect(result.streak).toBe(7);
    expect(mocks.setUserStreak).toHaveBeenCalledWith(
      expect.objectContaining({ streak: 7, userId: "user-1" })
    );
  });

  it("resets the streak when a user misses more than STREAK_FREEZE_DAYS (1) days", async () => {
    // Last played 3 days ago (diff = 3 > STREAK_FREEZE_DAYS + 1 → freeze expired).
    mocks.getUserStreak.mockResolvedValue({
      id: "user-1",
      streak: 10,
      longest_streak: 10,
      last_play_day: "2026-05-27",
      streak_repairs_this_month: 0,
      streak_repair_available: true,
    });
    mocks.setUserStreak.mockResolvedValue({
      id: "user-1",
      streak: 1,
      longest_streak: 10,
      last_play_day: "2026-05-30",
      streak_repairs_this_month: 0,
      streak_repair_available: false,
    });

    const result = await updateStreak("user-1", new Date("2026-05-30T10:00:00Z"));

    expect(result.streak).toBe(1);
    expect(mocks.setUserStreak).toHaveBeenCalledWith(expect.objectContaining({ streak: 1 }));
  });

  // ── streak_frozen reflects real state (#743) ─────────────────────────────

  it("getStreakDetail returns streak_frozen: true when user is within the freeze window", async () => {
    // Last played 2 days ago (1 missed day = exactly STREAK_FREEZE_DAYS).
    mocks.getUserStreak.mockResolvedValue({
      id: "user-1",
      streak: 5,
      longest_streak: 5,
      last_play_day: "2026-05-28",
      streak_repairs_this_month: 0,
      streak_repair_available: true,
    });

    const result = await getStreakDetail("user-1", new Date("2026-05-30T10:00:00Z"));

    expect(result.streak_frozen).toBe(true);
  });

  it("getStreakDetail returns streak_frozen: false when user played today", async () => {
    mocks.getUserStreak.mockResolvedValue({
      id: "user-1",
      streak: 5,
      longest_streak: 5,
      last_play_day: "2026-05-30",
      streak_repairs_this_month: 0,
      streak_repair_available: true,
    });

    const result = await getStreakDetail("user-1", new Date("2026-05-30T10:00:00Z"));

    expect(result.streak_frozen).toBe(false);
  });

  it("getStreakDetail returns streak_frozen: false when freeze window has expired (more than 1 missed day)", async () => {
    // Last played 4 days ago (3 missed days > STREAK_FREEZE_DAYS).
    mocks.getUserStreak.mockResolvedValue({
      id: "user-1",
      streak: 5,
      longest_streak: 5,
      last_play_day: "2026-05-26",
      streak_repairs_this_month: 0,
      streak_repair_available: true,
    });

    const result = await getStreakDetail("user-1", new Date("2026-05-30T10:00:00Z"));

    // Freeze window has long passed; streak will reset on next play.
    expect(result.streak_frozen).toBe(false);
  });

  // ── longest_streak reflects historical maximum (#742) ───────────────────

  it("getStreakDetail returns the persisted longest_streak even after a streak break", async () => {
    // User had a 20-day streak (persisted as longest_streak) but their current streak is only 3.
    mocks.getUserStreak.mockResolvedValue({
      id: "user-1",
      streak: 3,
      longest_streak: 20,
      last_play_day: "2026-05-30",
      streak_repairs_this_month: 0,
      streak_repair_available: true,
    });

    const result = await getStreakDetail("user-1", new Date("2026-05-30T10:00:00Z"));

    // longest_streak must reflect the historical maximum, not the current value.
    expect(result.longest_streak).toBe(20);
    expect(result.current_streak).toBe(3);
  });

  describe("milestone detection (STREAK_MILESTONES widening)", () => {
    const today = new Date("2026-05-30T10:00:00Z");

    function mockConsecutiveDay(newStreak: number) {
      mocks.getUserStreak.mockResolvedValue({
        id: "user-1",
        streak: newStreak - 1,
        last_play_day: "2026-05-29",
        streak_repairs_this_month: 0,
        streak_repair_available: false,
      });
      mocks.setUserStreak.mockResolvedValue({
        id: "user-1",
        streak: newStreak,
        last_play_day: "2026-05-30",
        streak_repairs_this_month: 0,
        streak_repair_available: true,
      });
    }

    function mockStoredStreak(streak: number) {
      mocks.getUserStreak.mockResolvedValue({
        id: "user-1",
        streak,
        last_play_day: "2026-05-30",
        streak_repairs_this_month: 0,
        streak_repair_available: false,
      });
    }

    it.each([3, 7, 14, 30])("updateStreak emits the milestone metric for %i", async (n) => {
      mockConsecutiveDay(n);
      await updateStreak("user-1", today);
      expect(mocks.metricsInc).toHaveBeenCalledWith("streaks.milestones_reached_total", {
        milestone: String(n),
      });
    });

    it.each([2, 5, 8, 31])("updateStreak does not emit a milestone metric for %i", async (n) => {
      mockConsecutiveDay(n);
      await updateStreak("user-1", today);
      expect(mocks.metricsInc).not.toHaveBeenCalledWith(
        "streaks.milestones_reached_total",
        expect.anything()
      );
    });

    it.each([3, 7, 14, 30])("formatStreak reports milestoneJustHit for %i", async (n) => {
      mockStoredStreak(n);
      const result = await getStreak("user-1", today);
      expect(result.milestoneJustHit).toBe(true);
    });

    it.each([2, 5, 8, 31])("formatStreak reports milestoneJustHit=false for %i", async (n) => {
      mockStoredStreak(n);
      const result = await getStreak("user-1", today);
      expect(result.milestoneJustHit).toBe(false);
    });
  });
});
