import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CalcParams, SolutionResult } from "../types/calc";
import { buildCandidateSignature } from "./candidateSignature";
import { buildSudokuDecisionMatrix } from "./decisionMatrix";
import { DEFAULT_PARAMS } from "./defaultParams";
import { FactoryDesigner } from "./FactoryDesigner";

/** 只构造纯签名字段测试所需的最小对象，不把它冒充生产求解结果。 */
function fieldFixture(): SolutionResult {
  return {
    isMixed: false,
    baseConfig: { totalPower: 6400.04 },
    baseDetails: { autoBaseCount: 2 },
    oscillating: [{ fuelId: undefined, denominator: 45, limiterSpeed: null }],
    branchCount: 2,
    avgPower: 6966.66,
    waste: 1001.66,
    oscillatingFuel: { id: "valleyHigh" },
    fuel: { id: "wulingHigh" },
  } as unknown as SolutionResult;
}

describe("候选签名与原工厂口径一致", () => {
  it("字段顺序、燃料兜底、缺省限速与小数处理不变", () => {
    const solution = fieldFixture();
    const before = structuredClone(solution);
    assert.equal(
      buildCandidateSignature(solution),
      "mono|6400|2|valleyHigh:45:n|2|6966.7|1001.7",
    );
    assert.deepEqual(solution, before, "签名必须是纯读取，不修改解对象");
  });

  it("缺省台数、非有限限速和第二支路的处理保持不变", () => {
    const solution = fieldFixture();
    solution.isMixed = true;
    delete solution.baseDetails;
    solution.oscillatingFuel = null;
    solution.oscillating = [
      { denominator: 45, limiterSpeed: Number.POSITIVE_INFINITY },
      {
        fuelId: "wulingMid",
        denominator: 128,
        limiterSpeed: 1,
      },
    ] as SolutionResult["oscillating"];
    assert.equal(
      buildCandidateSignature(solution),
      "mix|6400|0|wulingHigh:45:n,wulingMid:128:1|2|6966.7|1001.7",
    );
  });

  it("抽取后生产案例的候选数量、签名稳定性和矩阵引用均保持", () => {
    const params = (): CalcParams => ({
      ...structuredClone(DEFAULT_PARAMS),
      targetPower: 7665,
      factoryRegion: "wuling",
      primaryFuelId: "wulingMid",
      autoPlanBasePools: true,
    });
    const designer = new FactoryDesigner(params());
    const first = designer.solveCandidates();
    const second = new FactoryDesigner(params()).solveCandidates();
    assert.equal(first.length, 1274);
    assert.equal(second.length, 1274);

    const firstSignatures = first.map(buildCandidateSignature);
    assert.equal(new Set(firstSignatures).size, first.length);
    assert.deepEqual(second.map(buildCandidateSignature), firstSignatures);

    const matrix = buildSudokuDecisionMatrix(first, designer.secondaryFuel?.id);
    for (const row of matrix.matrix) {
      for (const cell of row) {
        if (cell) assert.ok(first.includes(cell));
      }
    }
  });
});
