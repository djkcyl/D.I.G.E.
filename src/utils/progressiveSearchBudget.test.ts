import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  POOL_ADJUST_ATTEMPT_LIMIT,
  POOL_ADJUST_BUDGET_MS,
} from "./poolAdjustChain";
import {
  createSearchDeadline,
  readSearchBudget,
} from "./progressiveSearchBudget";

describe("渐进式搜索的共享预算", () => {
  it("所有后续尝试共用较早的绝对截止点和初始 attempt 计数", () => {
    let now = 10000;
    const deadline = createSearchDeadline(now);
    assert.equal(deadline, now + POOL_ADJUST_BUDGET_MS);
    let calls = 0;
    const read = () =>
      readSearchBudget({
        usedAttempts: 1,
        deadline,
        now: () => {
          calls += 1;
          return now;
        },
      });

    assert.deepEqual(read(), {
      canContinue: true,
      remainingMs: 8000,
      remainingAttempts: 17,
      reason: null,
    });
    now += 1250;
    assert.equal(read().remainingMs, 6750);
    assert.equal(read().remainingAttempts, 17);

    assert.equal(calls, 3, "每次读取只取一个一致的时间点");
    const consumedMore = readSearchBudget({
      usedAttempts: 5,
      deadline,
      now: () => now,
    });
    assert.equal(consumedMore.remainingAttempts, 13);
    assert.equal(consumedMore.remainingMs, 6750);
  });

  it("第 17 次后最多剩一次；第 18、19 次都不能发起", () => {
    const permitted = readSearchBudget({
      usedAttempts: POOL_ADJUST_ATTEMPT_LIMIT - 1,
      deadline: 8000,
      now: () => 0,
    });
    assert.equal(permitted.canContinue, true);
    assert.equal(permitted.remainingAttempts, 1);

    for (const usedAttempts of [
      POOL_ADJUST_ATTEMPT_LIMIT,
      POOL_ADJUST_ATTEMPT_LIMIT + 1,
    ]) {
      const status = readSearchBudget({
        usedAttempts,
        deadline: 8000,
        now: () => 0,
      });
      assert.equal(status.canContinue, false);
      assert.equal(status.remainingAttempts, 0);
      assert.equal(status.reason, "attempt_limit");
    }
    assert.equal(POOL_ADJUST_ATTEMPT_LIMIT, 18);
  });

  it("截止点相等或已过期都不能再启动下一次完整求解", () => {
    for (const now of [8000, 8001, 20000]) {
      const status = readSearchBudget({
        usedAttempts: 1,
        deadline: 8000,
        now: () => now,
      });
      assert.equal(status.canContinue, false);
      assert.equal(status.remainingMs, 0);
      assert.equal(status.remainingAttempts, 17);
      assert.equal(status.reason, "deadline");
    }
  });

  it("无效时钟、截止点、次数保守停止，不能变成无限预算", () => {
    const invalidQueries = [
      { usedAttempts: -1, deadline: 8000 },
      { usedAttempts: Number.NaN, deadline: 8000 },
      { usedAttempts: Number.POSITIVE_INFINITY, deadline: 8000 },
      { usedAttempts: 0.5, deadline: 8000 },
      { usedAttempts: 0, deadline: Number.NaN },
      { usedAttempts: 0, deadline: Number.POSITIVE_INFINITY },
    ];
    for (const query of invalidQueries) {
      const status = readSearchBudget({ ...query, now: () => 100 });
      assert.equal(status.canContinue, false);
      assert.equal(status.remainingAttempts, 0);
      assert.equal(status.remainingMs, 0);
      assert.equal(status.reason, "invalid_budget");
    }
    const badClock = readSearchBudget({
      usedAttempts: 0,
      deadline: 8000,
      now: () => {
        throw new Error("clock unavailable");
      },
    });
    assert.equal(badClock.canContinue, false);
    assert.equal(badClock.reason, "invalid_budget");
    for (const start of [
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER,
    ]) {
      assert.equal(createSearchDeadline(start), 0);
    }
  });
});
