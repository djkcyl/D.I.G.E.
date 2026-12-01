import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CalcParams, SolutionResult } from "../types/calc";
import type { SudokuDecisionMatrix } from "../types/matrix";
import { DEFAULT_PARAMS } from "./defaultParams";
import { poolDownMinTenths, solveWithPoolAdjustChain } from "./poolAdjustChain";
import { planProgressiveVariants } from "./progressiveSearchPlan";

/** 只用于纯计划验证的可识别候选，不冒充实际找到的替代工厂方案。 */
const fixture = {
  isMixed: true,
  baseConfig: { totalPower: 6400 },
  baseDetails: { autoBaseCount: 2 },
  branchCount: 2,
  avgPower: 7000,
  waste: 100,
  variance: 0,
  totalSplitters: 0,
  fuel: { id: "wulingHigh" },
} as unknown as SolutionResult;

function pools(maximumFirst: number, maximumSecond?: number): CalcParams {
  return structuredClone({
    ...DEFAULT_PARAMS,
    oscPools: [
      {
        id: "pool_0",
        enabled: true,
        fuelId: "wulingHigh",
        maxPerMin: maximumFirst,
      },
      ...(maximumSecond === undefined
        ? []
        : [
            {
              id: "pool_1",
              enabled: true,
              fuelId: "wulingHigh",
              maxPerMin: maximumSecond,
            },
          ]),
    ],
  } as CalcParams);
}

/** 通过真实调整链拿到经过确认的首个有效参数点：冗余宽限一次后得到合法候选。 */
function initialChain(params: CalcParams) {
  let firstPrecheck = true;
  return solveWithPoolAdjustChain(params, {
    solve: () => ({ candidates: [fixture] }),
    precheck: (_p, candidates) => {
      if (firstPrecheck) {
        firstPrecheck = false;
        return { kept: [], report: null };
      }
      return { kept: candidates, report: null };
    },
    build: (kept) =>
      ({ solutions: kept, matrix: [] }) as unknown as SudokuDecisionMatrix,
  });
}

describe("渐进式有限尝试计划", () => {
  it("优先池的首次有效参数不丢失，冗余不重复，其他池按受限轮询变化", () => {
    const input = pools(0.5, 1);
    const variants = [...planProgressiveVariants(input, initialChain(input))];
    const lastTier = variants[0];
    assert.ok(lastTier);
    assert.equal(lastTier.kind, "wasteRelax");
    assert.equal(lastTier.maxWaste, 3000);
    assert.equal(lastTier.tenths, 5, "首个有效投料量仍是基线");

    const rates = variants.filter((variant) => variant.kind !== "wasteRelax");
    assert.equal(variants.filter((v) => v.kind === "wasteRelax").length, 1);
    assert.deepEqual(
      rates.slice(0, 4).map((variant) => variant.poolIndex),
      [0, 1, 0, 1],
      "首选池之后由其他启用池插值，而不是组合乘法",
    );
    assert.equal(input.oscPools?.[0]?.maxPerMin, 0.5);
    assert.equal(input.oscPools?.[1]?.maxPerMin, 1);
    for (const variant of variants) {
      for (const index of [0, 1]) {
        const actual = variant.params.oscPools?.[index];
        if (index === variant.poolIndex) {
          assert.equal(actual?.maxPerMin, variant.tenths / 10);
        } else {
          assert.equal(
            actual,
            input.oscPools?.[index],
            "不在本轮的池必须保持同一配置，不叠加组合变化",
          );
        }
      }
    }
  });

  it("保留当前满速带，不把多条常驻降成全局 1.5 或低于其下界", () => {
    const input = pools(4.4);
    const chain = initialChain(input);
    const variants = [...planProgressiveVariants(input, chain)];
    assert.equal(chain.trace[chain.trace.length - 1]?.rateTenths, 44);
    assert.equal(chain.trace.length, 2);
    assert.equal(
      variants.filter((variant) => variant.kind === "wasteRelax").length,
      1,
    );
    const downward = variants
      .filter((variant) => variant.kind === "down")
      .map((variant) => variant.tenths);
    assert.equal(Math.min(...downward), poolDownMinTenths(input, 0));
    assert.equal(Math.min(...downward), 30);
    const upward = variants.filter((variant) => variant.kind === "up");
    assert.ok(upward.every((variant) => variant.tenths <= 45));
    assert.equal(input.oscPools?.[0]?.maxPerMin, 4.4);
    assert.ok(
      variants.every((variant) => variant.params.oscPools?.[0]?.enabled),
    );
    const preferred = planProgressiveVariants(input, chain, -1);
    assert.equal(
      [...preferred].every((variant) => variant.poolIndex === 0),
      true,
    );
  });

  it("其他池使用各自的投料基线，不套用首选池下限", () => {
    const input = pools(0.5, 4.4);
    const variants = [...planProgressiveVariants(input, initialChain(input))];
    const lowerForOther = variants.find(
      (variant) => variant.poolIndex === 1 && variant.kind === "down",
    );
    assert.ok(lowerForOther);
    assert.equal(lowerForOther.tenths, 43);
    assert.equal(lowerForOther.params.oscPools?.[1]?.maxPerMin, 4.3);
    assert.equal(lowerForOther.params.oscPools?.[0]?.maxPerMin, 0.5);
  });

  it("空池和没有有效投料目标时不枚举任何变体", () => {
    const input = structuredClone(DEFAULT_PARAMS);
    const noCandidates = solveWithPoolAdjustChain(input, {
      solve: () => ({ candidates: [] }),
      precheck: (_p, candidates) => ({ kept: candidates, report: null }),
      build: () =>
        ({ solutions: [], matrix: [] }) as unknown as SudokuDecisionMatrix,
    });
    assert.deepEqual([...planProgressiveVariants(input, noCandidates)], []);
  });

  it("不重复已消耗的冗余档位，且非法首选下标不导向空池", () => {
    const input = pools(0.5);
    const chain = initialChain(input);
    const variants = [...planProgressiveVariants(input, chain)];
    assert.equal(chain.trace.length, 2);
    assert.equal(
      variants.length,
      16,
      "已用过 2000W 宽限，剩余只有 3000W 与 15 个投料变体",
    );
    assert.equal(chain.trace.length + variants.length, 18);
    assert.equal(
      new Set(variants.map((variant) => variant.kind)).size > 1,
      true,
    );
    assert.equal(variants[0]?.poolIndex, 0);
    const other = [...planProgressiveVariants(input, initialChain(input), 999)];
    assert.deepEqual(
      other.map((variant) => ({ kind: variant.kind, tenths: variant.tenths })),
      variants.map((variant) => ({
        kind: variant.kind,
        tenths: variant.tenths,
      })),
    );
  });
});
