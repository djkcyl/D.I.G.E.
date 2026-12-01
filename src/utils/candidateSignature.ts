import type { SolutionResult } from "../types/calc";

/** 沿用工厂已有候选去重口径；保持原对象不变，不把接口包装成另一套排序规则。 */
export function buildCandidateSignature(solution: SolutionResult): string {
  const round = (value: number, digits: number): number => {
    const factor = 10 ** digits;
    return Math.round(value * factor) / factor;
  };
  const branchKey = (solution.oscillating || [])
    .map((b) => {
      const fid = b.fuelId ?? solution.oscillatingFuel?.id ?? solution.fuel.id;
      const lim =
        b.limiterSpeed == null || !Number.isFinite(b.limiterSpeed)
          ? "n"
          : String(b.limiterSpeed);
      return `${fid}:${b.denominator}:${lim}`;
    })
    .join(",");
  return [
    solution.isMixed ? "mix" : "mono",
    round(solution.baseConfig.totalPower, 1),
    solution.baseDetails?.autoBaseCount ?? 0,
    branchKey,
    solution.branchCount,
    round(solution.avgPower, 1),
    round(solution.waste, 1),
  ].join("|");
}
