/**
 * 内置保留有效自定义池的意图，并按实际投料解释结果。
 * 只选择/描述同一份真实候选数据，不构造解，不另跑物理模型。
 */

import type { CalcParams, OscPoolConfig, SolutionResult } from "../types/calc";
import { resolveFuel } from "./constants";
import { compareSolutions } from "./decisionMatrix";
import { buildPoolSegments } from "./poolChartSegments";
import { toFeedTenths } from "./poolFeedSplit";

export interface PoolPreferenceFeedback {
  poolId: string;
  fuelId: string;
  /** 绿色 <= 原投料；黄色 > 原投料；红色未保留意图解。 */
  kind: "preferred" | "costly" | "no_match";
  locked: boolean;
  requestedRate: number;
  actualRate?: number;
  poolAverageW?: number;
  poolRatedW?: number;
  actualPower?: number;
  waste?: number;
  minBatteryPercent?: number;
  changedFeed: boolean;
}

/** 旧 preferUse 不再替代用户保留意图；启用的有效池默认都参与。 */
function requestedIndexes(params: CalcParams): number[] {
  return (params.oscPools ?? []).flatMap((pool, index) => {
    if (
      !pool ||
      pool.enabled === false ||
      !pool.fuelId ||
      pool.fuelId === "none" ||
      toFeedTenths(pool.maxPerMin) <= 0
    ) {
      return [];
    }
    return [index];
  });
}

/** 同时检查实体池身份、燃料、投料与锁定值，停用/不匹配就不成立。 */
function actualPool(
  params: Pick<CalcParams, "oscPools">,
  index: number,
  original: OscPoolConfig,
) {
  const actual = params.oscPools?.[index];
  if (
    !actual ||
    actual.id !== original.id ||
    actual.fuelId !== original.fuelId ||
    actual.enabled === false
  ) {
    return null;
  }
  const actualTenths = toFeedTenths(actual.maxPerMin);
  if (actualTenths <= 0) return null;
  if (
    original.lockFeedRate === true &&
    actualTenths !== toFeedTenths(original.maxPerMin)
  ) {
    return null;
  }
  return actual;
}

export function hasPreferredPoolIntent(params: CalcParams): boolean {
  return requestedIndexes(params).length > 0;
}

/** 只从同一次返回域的对象中选择，便于 App 保存其下标及格位。 */
export function choosePreferredSolution(
  params: CalcParams,
  solutions: SolutionResult[],
): SolutionResult | undefined {
  const required = requestedIndexes(params);
  if (required.length === 0) return undefined;

  const matches = solutions.filter((solution) =>
    required.every((index) => {
      const original = params.oscPools?.[index];
      if (!original || !solution.effectiveParams) return false;
      return Boolean(actualPool(solution.effectiveParams, index, original));
    }),
  );
  if (matches.length === 0) return undefined;
  matches.sort((a, b) =>
    compareSolutions(
      a,
      b,
      a.effectiveParams?.secondaryFuelId ?? b.effectiveParams?.secondaryFuelId,
    ),
  );
  return matches[0];
}

/** 描述当前真实选择，固定区分无需增投、被迫增投和未保留。 */
export function describePoolPreference(
  originalParams: CalcParams,
  selected: SolutionResult | undefined,
  requestedIndex?: number,
): PoolPreferenceFeedback | null {
  const indices = requestedIndexes(originalParams);
  const preferred =
    requestedIndex !== undefined && indices.includes(requestedIndex)
      ? requestedIndex
      : indices[0];
  if (preferred === undefined) return null;
  const requested = originalParams.oscPools?.[preferred];
  if (!requested) return null;

  const actualParams = selected?.effectiveParams;
  const actual =
    actualParams && Array.isArray(actualParams.oscPools)
      ? actualPool(actualParams, preferred, requested)
      : null;
  const segments = buildPoolSegments(actualParams);
  const fuel = resolveFuel(
    requested.fuelId,
    actualParams?.fuelOverrides ?? originalParams.fuelOverrides,
  );
  const mean = actual ? segments[preferred]?.averageWatt : undefined;
  const requestedRate = Number.isFinite(requested.maxPerMin)
    ? (requested.maxPerMin ?? 0)
    : 0;
  const actualRate = actual?.maxPerMin;
  const requestedTenths = toFeedTenths(requestedRate);
  const actualTenths = toFeedTenths(actualRate);
  const kind =
    !selected || !actual
      ? "no_match"
      : actualTenths > requestedTenths
        ? "costly"
        : "preferred";

  return {
    poolId: requested.id,
    fuelId: requested.fuelId,
    kind,
    locked: requested.lockFeedRate === true,
    requestedRate,
    actualRate,
    ...(Number.isFinite(mean) ? { poolAverageW: mean } : {}),
    ...(fuel && Number.isFinite(fuel.power) ? { poolRatedW: fuel.power } : {}),
    ...(Number.isFinite(selected?.avgPower)
      ? { actualPower: selected?.avgPower }
      : {}),
    ...(Number.isFinite(selected?.waste) ? { waste: selected?.waste } : {}),
    ...(Number.isFinite(selected?.minBatteryPercent)
      ? { minBatteryPercent: selected?.minBatteryPercent }
      : {}),
    changedFeed: !actual || actualTenths !== requestedTenths,
  };
}
