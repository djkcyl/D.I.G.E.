import type {
  CalcParams,
  PoolAdjustInfo,
  PoolAdjustTraceStep,
  WasteRelaxInfo,
} from "../types/calc";
import { MIN_BATTERY_CUTOFF, type SudokuDecisionMatrix } from "../types/matrix";
import { CONSTANTS, resolveFuel } from "./constants";
import { normalizeDeviceLimit, poolPowerForRate } from "./oscBudget";

export const POOL_SURPLUS_MARGIN_W = 20;

export interface PoolBatteryNeed {
  /** 所有带零头的池的零头平均功率之和（W） */
  remW: number;
  /** 最长的熄火时长（s） */
  tOff: number;
  /** 蓄电池可用电量（J）= 容量 × (1 − 下限%) */
  usableEnergy: number;
  /** 最低富余功率（W）；≤ 0 表示电池足够兜底，不需要富余 */
  wNeed: number;
  /** 参与估计的池数 */
  poolCount: number;
}

export interface PoolPrecheckReport extends PoolBatteryNeed {
  /** 实际剔除阈值 = wNeed + POOL_SURPLUS_MARGIN_W */
  requiredWaste: number;
  /** 预检前候选解数量 */
  total: number;
  /** 被剔除的数量（含下面的 unsimulated） */
  removed: number;
  /** 其中因热能池那一路未真正参与仿真 / 周期不是池进料周期整数倍而剔除的数量 */
  unsimulated?: number;
  /** 候选非空但全部被剔除 */
  allRemoved: boolean;
}

export function computePoolBatteryNeed(
  params: CalcParams,
): PoolBatteryNeed | null {
  try {
    let remW = 0;
    let tOff = 0;
    let poolCount = 0;
    for (const cfg of params.oscPools ?? []) {
      // 过滤口径与 FactoryDesigner 构造函数一致
      if (!cfg || cfg.enabled === false) continue;
      if (!cfg.fuelId || cfg.fuelId === "none") continue;
      const fuel = resolveFuel(cfg.fuelId, params.fuelOverrides);
      if (!fuel) continue;
      const perMin = Number(cfg.maxPerMin) || 0;
      if (!(perMin > 0)) continue;
      const rated = poolPowerForRate(fuel, perMin, {
        deviceLimit: normalizeDeviceLimit(cfg.deviceLimit),
      });
      const d = rated.remainderDenominator;
      if (d == null || !(d > 0) || !(rated.remainderWatt > 0)) continue;
      // 与 FactoryDesigner.poolSegments 同口径：cycle = 2·D，onDuration = min(burnTime, cycle)
      const cycle = 2 * d;
      const off = cycle - Math.min(fuel.burnTime, cycle);
      if (!(off > 0)) continue;
      remW += rated.remainderWatt;
      tOff = Math.max(tOff, off);
      poolCount += 1;
    }
    if (poolCount === 0 || !(tOff > 0)) return null;
    const usableEnergy =
      CONSTANTS.BATTERY_CAPACITY * (1 - MIN_BATTERY_CUTOFF / 100);
    const wNeed = remW - usableEnergy / tOff;
    if (!Number.isFinite(wNeed)) return null;
    return { remW, tOff, usableEnergy, wNeed, poolCount };
  } catch {
    return null;
  }
}

/** 侧栏展示用：至少需要的富余（W，向上取整，含裕量）；不需要时返回 null */
export function poolSurplusHintWatt(
  need: PoolBatteryNeed | null,
): number | null {
  if (!need || !(need.wNeed > 0)) return null;
  return Math.ceil(need.wNeed + POOL_SURPLUS_MARGIN_W);
}

/**
 * 每个会进仿真的池零头支路的进料周期（s）= 2·D。
 * 口径与 FactoryDesigner.poolBranches 一致：remainderDenominator > 0 且 remainderWatt > 0。
 */
export function computePoolFeedCycles(params: CalcParams): number[] {
  try {
    const cycles: number[] = [];
    for (const cfg of params.oscPools ?? []) {
      if (!cfg || cfg.enabled === false) continue;
      if (!cfg.fuelId || cfg.fuelId === "none") continue;
      const fuel = resolveFuel(cfg.fuelId, params.fuelOverrides);
      if (!fuel) continue;
      const perMin = Number(cfg.maxPerMin) || 0;
      if (!(perMin > 0)) continue;
      const rated = poolPowerForRate(fuel, perMin, {
        deviceLimit: normalizeDeviceLimit(cfg.deviceLimit),
      });
      const d = rated.remainderDenominator;
      if (d == null || !(d > 0) || !(rated.remainderWatt > 0)) continue;
      cycles.push(2 * d);
    }
    return cycles;
  } catch {
    return [];
  }
}

export interface PoolSimShape {
  period?: number;
  branchCount?: number;
  burnStateLog?: unknown[];
  minBatteryPercent?: number;
  poolSimulated?: boolean;
}

export function isPoolBranchSimulated(
  sol: PoolSimShape,
  cycles: number[],
): boolean {
  if (cycles.length === 0) return true;
  const period = sol.period;
  if (typeof period !== "number") return false;
  if (!(period > 0) || !Number.isFinite(period)) return false;
  for (const c of cycles) {
    const k = period / c;
    const n = Math.round(k);
    if (n < 1 || Math.abs(k - n) > 1e-6) return false;
  }
  if (
    !sol.poolSimulated ||
    (sol.minBatteryPercent ?? 0) < MIN_BATTERY_CUTOFF - 1e-6
  )
    return false;
  return true;
}

export function filterByPoolBattery<T extends { waste: number } & PoolSimShape>(
  params: CalcParams,
  candidates: T[],
): { kept: T[]; report: PoolPrecheckReport | null } {
  try {
    const cycles = computePoolFeedCycles(params);
    const simulated = candidates.filter((s) =>
      isPoolBranchSimulated(s, cycles),
    );
    const unsimulated = candidates.length - simulated.length;
    const need = computePoolBatteryNeed(params);
    if (!need || !(need.wNeed > 0)) {
      if (unsimulated === 0) return { kept: candidates, report: null };
      const usableEnergy =
        CONSTANTS.BATTERY_CAPACITY * (1 - MIN_BATTERY_CUTOFF / 100);
      return {
        kept: simulated,
        report: {
          remW: need?.remW ?? 0,
          tOff: need?.tOff ?? 0,
          usableEnergy: need?.usableEnergy ?? usableEnergy,
          wNeed: need?.wNeed ?? 0,
          poolCount: need?.poolCount ?? cycles.length,
          requiredWaste: 0,
          total: candidates.length,
          removed: unsimulated,
          unsimulated,
          allRemoved: candidates.length > 0 && simulated.length === 0,
        },
      };
    }
    const requiredWaste = need.wNeed + POOL_SURPLUS_MARGIN_W;
    const kept = simulated.filter(
      (s) =>
        Number.isFinite(s.waste) &&
        (s.minBatteryPercent ?? 0) >= MIN_BATTERY_CUTOFF - 1e-6,
    );
    return {
      kept,
      report: {
        ...need,
        requiredWaste,
        total: candidates.length,
        removed: candidates.length - kept.length,
        unsimulated,
        allRemoved: candidates.length > 0 && kept.length === 0,
      },
    };
  } catch {
    return { kept: [], report: null };
  }
}

export interface PoolAdjustAttachment {
  wasteRelax?: WasteRelaxInfo;
  poolAdjust?: PoolAdjustInfo;
  poolAdjustTrace?: PoolAdjustTraceStep[];
  timedOut?: boolean;
  /** 采用那次预检给出的最低富余（W，向上取整），PoolAdjustNotice 用 */
  requiredSurplusW?: number;
}

/** 写法同 attachPoolUsage：把调度链信息挂到每个方案与决策盘格子上 */
export function attachPoolAdjust(
  result: SudokuDecisionMatrix,
  info: PoolAdjustAttachment,
): void {
  const entries = Object.entries(info).filter(([, v]) => v !== undefined);
  if (entries.length === 0) return;
  const apply = (target: Record<string, unknown>) => {
    for (const [k, v] of entries) target[k] = v;
  };
  for (const s of result.solutions ?? []) {
    if (s && typeof s === "object") apply(s as Record<string, unknown>);
  }
  const grid = (result as { matrix?: unknown }).matrix;
  if (!Array.isArray(grid)) return;
  for (const row of grid) {
    if (!Array.isArray(row)) continue;
    for (const cell of row) {
      if (cell && typeof cell === "object") {
        apply(cell as Record<string, unknown>);
      }
    }
  }
}
