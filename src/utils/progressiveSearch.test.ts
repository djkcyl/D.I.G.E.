import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CalcParams, SolutionResult } from "../types/calc";
import { DEFAULT_PARAMS } from "./defaultParams";
import { solveWithPoolAdjustChain } from "./poolAdjustChain";
import {
  type ProgressiveEventMap,
  runProgressiveSearch,
} from "./progressiveSearch";

const seed = {
  isMixed: false,
  baseConfig: { totalPower: 6900 },
  baseDetails: { autoBaseCount: 1 },
  branchCount: 1,
  avgPower: 6900,
  waste: 40,
  variance: 1,
  totalSplitters: 0,
  oscillating: [{ fuelId: "wulingHigh", denominator: 45, limiterSpeed: null }],
  fuel: { id: "wulingHigh" },
} as unknown as SolutionResult;

function poolParams(count = 1): CalcParams {
  return structuredClone({
    ...DEFAULT_PARAMS,
    oscPools: Array.from({ length: count }, (_, index) => ({
      id: `pool_${index}`,
      enabled: true,
      fuelId: "wulingHigh",
      maxPerMin: index === 0 ? 0.5 : 1,
    })),
  } as CalcParams);
}

function startWithSeed(params: CalcParams, deadline?: number) {
  return solveWithPoolAdjustChain(
    params,
    {
      solve: () => ({ candidates: [seed], secondaryId: "valleyHigh" }),
      precheck: (_p, candidates) => ({ kept: candidates, report: null }),
    },
    { deadline },
  );
}

const precheck = (_parameters: CalcParams, candidates: SolutionResult[]) => ({
  kept: candidates,
});

type Message<K extends keyof ProgressiveEventMap = keyof ProgressiveEventMap> =
  {
    type: K;
    payload: ProgressiveEventMap[K];
  };

describe("首轮先行与受控扩展", () => {
  it("首个有效解先行，之后优先池与投料变体按共享预算结束", async () => {
    const params = poolParams(2);
    const attempts: Array<{
      rate: number | undefined;
      poolIndex: number;
      kind: string;
      maxWaste: number;
    }> = [];
    const messages: Message[] = [];
    const result = await runProgressiveSearch(
      params,
      {
        start: startWithSeed,
        solveVariant: (p, _variant, context) => {
          attempts.push({
            rate: p.oscPools?.[context.poolIndex]?.maxPerMin,
            poolIndex: context.poolIndex,
            kind: context.sourceKind,
            maxWaste: context.maxWaste,
          });
          return {
            candidates: [
              {
                ...seed,
                branchCount: context.poolIndex + 1,
                avgPower: 7000 + attempts.length,
                waste: 5,
              },
            ],
            secondaryId: "valleyHigh",
          };
        },
        precheck,
        now: () => 0,
      },
      <K extends keyof ProgressiveEventMap>(
        type: K,
        payload: ProgressiveEventMap[K],
      ) => {
        messages.push({ type, payload } as Message<K>);
      },
    );

    assert.equal(messages[0]?.type, "first_result");
    assert.ok(messages.some((message) => message.type === "update_result"));
    assert.equal(result.hasFirstResult, true);
    assert.equal(result.attemptsUsed, 18);
    assert.equal(attempts.length, 17, "最多 17 次扩展，不能跑第 19 次");
    assert.equal(result.reason, "attempt_limit");
    assert.equal(result.budget.reason, "attempt_limit");
    assert.ok(result.solutions.length > 0);
    assert.equal(attempts[0]?.kind, "wasteRelax");
    assert.equal(attempts[1]?.kind, "wasteRelax");
    assert.equal(attempts[2]?.kind, "down");
    assert.equal(attempts[2]?.poolIndex, 0);
    assert.equal(attempts[2]?.rate, 0.4);
    assert.equal(attempts[3]?.poolIndex, 1);
    assert.equal(attempts[3]?.rate, 0.9);
  });

  it("没有首个有效解时停止在 no_solution，不伪造 first_result", async () => {
    const events: string[] = [];
    const result = await runProgressiveSearch(
      poolParams(),
      {
        start: (p, deadline) =>
          solveWithPoolAdjustChain(
            p,
            {
              solve: () => ({ candidates: [] }),
              precheck: (_p, candidates) => ({
                kept: candidates,
                report: null,
              }),
            },
            { deadline },
          ),
        solveVariant: () => {
          throw new Error("凡是被割除或无解时都应在此停止");
        },
        precheck,
        now: () => 0,
      },
      (type) => events.push(type),
    );
    assert.equal(result.hasFirstResult, false);
    assert.equal(result.reason, "no_solution");
    assert.equal(result.attemptsUsed, 1);
    assert.equal(result.solutions.length, 0);
    assert.deepEqual(events, []);
  });

  it("到达截止时间时保留首个有效解，不能再发起扩展", async () => {
    let now = 1000;
    let extended = 0;
    const result = await runProgressiveSearch(
      poolParams(),
      {
        start: startWithSeed,
        solveVariant: () => {
          extended += 1;
          return { candidates: [] };
        },
        precheck,
        now: () => now,
        yieldToHost: async () => {
          now += 9000;
          await Promise.resolve();
        },
      },
      () => undefined,
    );
    assert.equal(result.hasFirstResult, true);
    assert.equal(result.reason, "deadline");
    assert.equal(extended, 0);
    assert.ok(result.solutions.length > 0);
  });

  it("收到取消时停止扩展，已经收到的首解仍是有效状态", async () => {
    let cancelled = false;
    let extended = 0;
    const events: string[] = [];
    const result = await runProgressiveSearch(
      poolParams(),
      {
        start: startWithSeed,
        solveVariant: () => {
          extended += 1;
          return { candidates: [] };
        },
        precheck,
        shouldCancel: () => cancelled,
        yieldToHost: async () => {
          await Promise.resolve();
        },
        now: () => 0,
      },
      (type) => {
        events.push(type);
        if (type === "first_result") cancelled = true;
      },
    );
    assert.equal(result.reason, "cancelled");
    assert.equal(result.hasFirstResult, true);
    assert.equal(extended, 0);
    assert.equal(result.attemptsUsed, 1);
    assert.ok(result.solutions.length > 0);
    assert.ok(events.includes("first_result"));
  });

  it("扩展中的异常必须由受限 summary 返回，并保住首解", async () => {
    const result = await runProgressiveSearch(
      poolParams(),
      {
        start: startWithSeed,
        solveVariant: () => {
          throw new Error("扩展求解失败");
        },
        precheck,
        now: () => 0,
      },
      () => undefined,
    );
    assert.equal(result.hasFirstResult, true);
    assert.equal(result.reason, "error");
    assert.equal(result.error, "扩展求解失败");
    assert.equal(result.attemptsUsed, 2);
    assert.equal(result.solutions[0], seed);
  });

  it("首个有效解之前取消则不启动首轮，也不发送 first_result", async () => {
    let started = 0;
    const result = await runProgressiveSearch(
      poolParams(),
      {
        start: (p, deadline) => {
          started += 1;
          return startWithSeed(p, deadline);
        },
        solveVariant: () => ({ candidates: [] }),
        precheck,
        shouldCancel: () => true,
        now: () => 0,
      },
      () => undefined,
    );
    assert.equal(started, 0);
    assert.equal(result.hasFirstResult, false);
    assert.equal(result.reason, "cancelled");
    assert.equal(result.attemptsUsed, 0);
  });
});
