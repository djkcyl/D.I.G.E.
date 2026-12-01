import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CalcParams, SolutionResult } from "../types/calc";
import { DEFAULT_PARAMS } from "./defaultParams";
import { FactoryDesigner } from "./FactoryDesigner";
import type { PoolDowngradeSolveOutput } from "./poolBatteryPrecheck";
import {
  computePoolBatteryNeed,
  POOL_SURPLUS_MARGIN_W,
  solveWithPoolDowngrade,
} from "./poolBatteryPrecheck";

function params(rate = 0.5): CalcParams {
  return structuredClone({
    ...DEFAULT_PARAMS,
    targetPower: 7665,
    factoryRegion: "valley",
    manualBaseLines: [],
    oscPools: [
      {
        id: "budget-pool",
        fuelId: "wulingHigh",
        enabled: true,
        deviceLimit: 48,
        maxPerMin: rate,
      },
    ],
  }) as CalcParams;
}

/** 用真实工厂实例产出一个完整结果，专门用于首解保留验证。 */
function validFirstResult(): SolutionResult {
  const requiredWaste =
    (computePoolBatteryNeed(params())?.wNeed ?? 0) + POOL_SURPLUS_MARGIN_W;
  const first = new FactoryDesigner(params())
    .solve()
    .solutions.find((sol) => sol.waste >= requiredWaste);
  assert.ok(first, "这个实际夹具必须给出首个有效方案，而不是制造测试替身");
  return structuredClone(first);
}

function noSolution(): PoolDowngradeSolveOutput {
  return { candidates: [], secondaryId: null };
}

describe("legacy solveWithPoolDowngrade shared budget", () => {
  it("默认初次加17步为18次，不启用旧400次路径", () => {
    const options = { startedAtEpochMs: 100, now: () => 101 };
    const first = solveWithPoolDowngrade(params(2), noSolution, options);
    const second = solveWithPoolDowngrade(params(2), noSolution, {
      ...options,
      maxAttempts: 90,
    });

    for (const result of [first, second]) {
      assert.equal(result.attempts, 18);
      assert.equal(result.stopReason, "attempt_limit");
      assert.equal(result.result.solutions.length, 0);
      assert.equal(result.result.defaultSelection, null);
      assert.equal(result.result.matrix[2][2], null);
    }
  });

  it("较小的非标 attempt 上限在attempt之间生效", () => {
    const result = solveWithPoolDowngrade(params(2), noSolution, {
      maxAttempts: 5,
      startedAtEpochMs: 100,
      now: () => 101,
    });
    assert.equal(result.attempts, 5);
    assert.equal(result.stopReason, "attempt_limit");
  });

  it("非法、负数和Infinity次数配置不绕过有限封顶", () => {
    const invalid = solveWithPoolDowngrade(params(2), noSolution, {
      maxAttempts: Number.NaN,
      startedAtEpochMs: 100,
      now: () => 101,
    });
    const infinite = solveWithPoolDowngrade(params(2), noSolution, {
      maxAttempts: Number.POSITIVE_INFINITY,
      startedAtEpochMs: 100,
      now: () => 101,
    });
    const negative = solveWithPoolDowngrade(params(2), noSolution, {
      maxAttempts: -10,
      startedAtEpochMs: 100,
      now: () => 101,
    });

    assert.equal(invalid.attempts, 18);
    assert.equal(infinite.attempts, 18);
    assert.equal(negative.attempts, 1);
    assert.equal(negative.stopReason, "attempt_limit");
  });

  it("首轮已经过期时直接显式停止，不请求求解器", () => {
    let calls = 0;
    const output = solveWithPoolDowngrade(
      params(),
      () => {
        calls += 1;
        return { candidates: [validFirstResult()], secondaryId: null };
      },
      {
        deadline: 10,
        startedAtEpochMs: 100,
        now: () => 101,
      },
    );

    assert.equal(calls, 0);
    assert.equal(output.attempts, 0);
    assert.equal(output.stopReason, "deadline");
    assert.equal(output.result.defaultSelection, null);
    assert.equal(output.result.solutions.length, 0);
    assert.equal(output.result.matrix.length, 3);
    assert.equal(
      output.result.matrix.every((row) => row.every((cell) => cell === null)),
      true,
    );
  });

  it("非法显式deadline保守终止并暴露invalid_budget", () => {
    for (const invalid of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      const output = solveWithPoolDowngrade(params(), noSolution, {
        deadline: invalid,
        startedAtEpochMs: 100,
        now: () => 101,
      });
      assert.equal(output.attempts, 0);
      assert.equal(
        output.stopReason,
        invalid === -1 ? "deadline" : "invalid_budget",
      );
    }
  });

  it("deadline在下一次attempt前停止重试，同时保留valid first result", () => {
    const candidate = validFirstResult();
    let clock = 1001;
    let calls = 0;
    const output = solveWithPoolDowngrade(
      params(),
      () => {
        calls += 1;
        clock = 1011; // 有效结果返回后，已进入下一次attempt的截止点
        if (calls === 1) return { candidates: [candidate], secondaryId: null };
        return noSolution();
      },
      {
        deadline: 1010,
        startedAtEpochMs: 1000,
        now: () => clock++,
      },
    );

    assert.equal(output.attempts, 1);
    assert.equal(calls, 1);
    assert.equal(output.stopReason, "deadline");
    assert.deepEqual(output.result.solutions, [candidate]);
  });

  it("宿主明确给出的更早绝对截止点优先于默认8秒", () => {
    let calls = 0;
    const output = solveWithPoolDowngrade(
      params(),
      () => {
        calls += 1;
        return { candidates: [], secondaryId: null };
      },
      {
        startedAtEpochMs: 1_000_000,
        deadline: 1_001,
        now: () => 1_010,
      },
    );

    assert.equal(output.attempts, 0);
    assert.equal(output.stopReason, "deadline");
    assert.equal(calls, 0);
  });

  it("单次同步求解不承诺硬中断，真实首解不因越过墙钟而被删除", () => {
    const candidate = validFirstResult();
    let clock = 1001;
    const output = solveWithPoolDowngrade(
      params(),
      () => {
        clock = 9001; // 已经超过默认起点1000+8000的deadline
        return { candidates: [candidate], secondaryId: null };
      },
      {
        startedAtEpochMs: 1000,
        now: () => clock,
      },
    );

    assert.equal(output.attempts, 1);
    assert.equal(output.stopReason, "deadline");
    assert.deepEqual(output.result.solutions, [candidate]);
  });

  it("solver异常仍然直接向外抛出，不包装成预算问题或空结果", () => {
    assert.throws(
      () =>
        solveWithPoolDowngrade(
          params(),
          () => {
            throw new Error("solver exploded");
          },
          {
            startedAtEpochMs: 1000,
            now: () => 1001,
          },
        ),
      /solver exploded/,
    );
  });

  it("无活动池的一次求解超过截止点时也明确标记停止原因", () => {
    const input = params();
    input.oscPools = [];
    let clock = 1001;
    let calls = 0;
    const output = solveWithPoolDowngrade(
      input,
      () => {
        calls += 1;
        clock = 1011;
        return noSolution();
      },
      { deadline: 1010, startedAtEpochMs: 1000, now: () => clock },
    );

    assert.equal(calls, 1);
    assert.equal(output.attempts, 1);
    assert.equal(output.stopReason, "deadline");
    const result = output.result;
    assert.equal(result.solutions.length, 0);
    assert.equal(output.poolUsage?.reason, "inactive");
  });

  it("无活动池仍保持原有inactive语义和一次正常求解", () => {
    const candidate = validFirstResult();
    const input = params();
    input.oscPools = [];
    const output = solveWithPoolDowngrade(
      input,
      () => ({
        candidates: [candidate],
        secondaryId: null,
      }),
      { startedAtEpochMs: 100, now: () => 101 },
    );

    assert.equal(output.attempts, 1);
    assert.equal(output.stopReason, undefined);
    assert.equal(output.poolUsage?.reason, "inactive");
    assert.equal(output.result.solutions.length, 1);
  });
});
