/**
 * 渐进扩展的有限尝试计划。首个有效解的参数点是基线，其他变体不逐级累加组合。
 * 复用既有 poolAdjust 的计划与边界；预算截止和尝试次数由调用方统一核算。
 */
import type { CalcParams, OscPoolConfig } from "../types/calc";
import type {
  PoolAdjustAttempt,
  PoolAdjustAttemptKind,
  PoolAdjustChainResult,
} from "./poolAdjustChain";
import {
  effectiveMaxWaste,
  isLockedFeed,
  planPoolAdjustSteps,
  poolDownMinTenths,
  poolUpMaxTenths,
  toRateTenths,
} from "./poolAdjustChain";

export type ProgressiveVariantKind = Exclude<PoolAdjustAttemptKind, "initial">;

export interface ProgressiveVariant {
  poolIndex: number;
  kind: ProgressiveVariantKind;
  tenths: number;
  maxWaste: number;
  /** 从这个变体自身基线派生，不替代调用方未选择的原始参数。 */
  params: CalcParams;
}

function activePoolIndices(params: CalcParams): number[] {
  const result: number[] = [];
  for (const [index, pool] of (params.oscPools ?? []).entries()) {
    if (
      pool?.enabled !== false &&
      pool.fuelId &&
      pool.fuelId !== "none" &&
      toRateTenths(pool.maxPerMin) > 0
    ) {
      result.push(index);
    }
  }
  return result;
}

function applyVariant(
  source: CalcParams,
  poolIndex: number,
  step: { tenths: number; maxWaste: number },
): CalcParams {
  return {
    ...source,
    maxWaste: step.maxWaste,
    oscPools: source.oscPools?.map((pool, index): OscPoolConfig => {
      if (index !== poolIndex) return pool;
      if (isLockedFeed(pool)) {
        const tenths = toRateTenths(pool.maxPerMin);
        if (tenths <= 0 || pool.enabled === false) return pool;
        // 锁定只保留用户原档位，禁止扩展试探把它调档或关闭。
        return { ...pool, enabled: true, maxPerMin: tenths / 10 };
      }
      const enabled = step.tenths > 0;
      if (
        toRateTenths(pool.maxPerMin) === step.tenths &&
        (pool.enabled ?? true) === enabled
      ) {
        return pool;
      }
      return { ...pool, enabled, maxPerMin: step.tenths / 10 };
    }),
  };
}

function traceOf(chain: PoolAdjustChainResult): PoolAdjustAttempt | undefined {
  return chain.trace[chain.trace.length - 1];
}

/**
 * 先生成需要的全局冗余宽限，再按启用池轮询各自的既有 step 计划。
 * 返回类型仅为迭代器；真正求解前，worker 必须再次检查共享 deadline 与 attempts。
 */
export function* planProgressiveVariants(
  params: CalcParams,
  chain: PoolAdjustChainResult,
  preferredPoolIndex?: number,
): Generator<ProgressiveVariant, void, void> {
  const indices = activePoolIndices(params);
  if (indices.length === 0) return;

  const preferred =
    preferredPoolIndex !== undefined && indices.includes(preferredPoolIndex)
      ? preferredPoolIndex
      : indices[0];
  if (preferred === undefined) return;
  const ordered = [
    preferred,
    ...indices.filter((index) => index !== preferred),
  ];
  const last = traceOf(chain);
  const baseRate =
    last?.rateTenths ?? toRateTenths(params.oscPools?.[preferred]?.maxPerMin);
  const baseWaste = last?.maxWaste ?? effectiveMaxWaste(params);

  // 原链可能通过降/升投料才得到首个合法解，不能把其他变体的主基线退回失败点。
  const baseline = applyVariant(params, preferred, {
    tenths: baseRate,
    maxWaste: baseWaste,
  });

  const firstPlan = planPoolAdjustSteps(
    baseWaste,
    baseRate,
    poolUpMaxTenths(params, preferred),
    poolDownMinTenths(params, preferred),
  );
  const globalTiers = firstPlan.filter(
    (step) => step.kind === "wasteRelax" && step.maxWaste > baseWaste,
  );
  for (const step of globalTiers) {
    if (
      step.kind === last?.kind &&
      step.tenths === last.rateTenths &&
      step.maxWaste === last.maxWaste
    ) {
      continue;
    }
    yield {
      poolIndex: preferred,
      kind: step.kind,
      tenths: step.tenths,
      maxWaste: step.maxWaste,
      params: applyVariant(baseline, preferred, step),
    };
  }

  const ratePlans = ordered.map((poolIndex) => {
    const rateTenths =
      poolIndex === preferred
        ? baseRate
        : toRateTenths(params.oscPools?.[poolIndex]?.maxPerMin);
    const steps = planPoolAdjustSteps(
      baseWaste,
      rateTenths,
      poolUpMaxTenths(params, poolIndex),
      poolDownMinTenths(params, poolIndex),
    ).filter(
      (step) =>
        step.kind !== "wasteRelax" &&
        !(
          poolIndex === preferred &&
          step.kind === last?.kind &&
          step.tenths === last.rateTenths &&
          step.maxWaste === last.maxWaste
        ),
    );
    return { poolIndex, steps };
  });

  for (let stepIndex = 0; ; stepIndex += 1) {
    let yielded = false;
    for (const plan of ratePlans) {
      const step = plan.steps[stepIndex];
      if (!step) continue;
      yielded = true;
      yield {
        poolIndex: plan.poolIndex,
        kind: step.kind,
        tenths: step.tenths,
        maxWaste: step.maxWaste,
        params: applyVariant(baseline, plan.poolIndex, step),
      };
    }
    if (!yielded) return;
  }
}
