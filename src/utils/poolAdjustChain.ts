/** Retry pool configurations with bounded steps and a shared deadline. */
import { GAME_CONFIG } from "../config/game";
import type { CalcParams, OscPoolConfig, SolutionResult } from "../types/calc";
import type { SudokuDecisionMatrix } from "../types/matrix";
import { resolveFuel } from "./constants";
import { buildSudokuDecisionMatrix } from "./decisionMatrix";
import type { PoolPrecheckReport } from "./poolBatteryPrecheck";
import { splitPoolFeedForFuel } from "./poolFeedSplit";
import { SOLVE_TIMEOUT_MS } from "./solveTimeout";

/** 放宽冗余上限的绝对档位（W） */
export const MAX_WASTE_RELAX_TIERS_W: readonly number[] = [2000, 3000];
/**
 * 整条链默认预算（ms）。取 App 侧 SOLVE_TIMEOUT_MS 的 80%，
 * 保证链先于 App terminate worker 停下并把 timedOut 带回去。
 */
export const POOL_ADJUST_BUDGET_MS = Math.floor(SOLVE_TIMEOUT_MS * 0.8);

export type PoolAdjustDirection = "none" | "down" | "up";
export type PoolAdjustAttemptKind = "initial" | "wasteRelax" | "down" | "up";

/** 一次求解尝试（诊断弹窗逐行列出） */
export interface PoolAdjustAttempt {
  /** 第几次求解（从 1 开始，含 initial） */
  index: number;
  kind: PoolAdjustAttemptKind;
  /** 本次求解使用的冗余上限（W） */
  maxWaste: number;
  /** 目标池投料量（个/分）= rateTenths / 10 */
  ratePerMin: number;
  rateTenths: number;
  /** 预检前候选数（求解器原始候选） */
  candidatesBefore: number;
  /** 预检后候选数；未跑预检时等于 candidatesBefore */
  candidatesAfter: number;
  /** 本次是否跑了预检（降到 0 且无其他启用池时跳过） */
  prechecked: boolean;
  /** 建盘后可展示的方案数（> 0 即视为可行） */
  solutions: number;
  /** 自链开始起累计耗时（ms） */
  elapsedMs: number;
}

export interface PoolAdjustInfo {
  direction: PoolAdjustDirection;
  fromPerMin: number;
  toPerMin: number;
  /** 仅 up：UI 显示「需要实际产出 ≥ X/分 才成立」 */
  requiredActualRatePerMin?: number;
}

export interface WasteRelaxInfo {
  /** 求解器实际生效的基准上限（W） */
  base: number;
  /** 找到解时使用的档位（W） */
  used: number;
}

export interface PoolAdjustSolveContext {
  kind: PoolAdjustAttemptKind;
  /** 本次应生效的冗余上限（W）；params.maxWaste 也已同步写入 */
  maxWaste: number;
  rateTenths: number;
  /** 目标池在 params.oscPools 中的下标；-1 = 无目标池 */
  poolIndex: number;
}

export interface PoolAdjustSolveOutput {
  candidates: SolutionResult[];
  secondaryId?: string | null;
}

export interface PoolAdjustPrecheckOutput {
  kept: SolutionResult[];
  report: PoolPrecheckReport | null;
}

export interface PoolAdjustDeps {
  solve: (
    params: CalcParams,
    ctx: PoolAdjustSolveContext,
  ) => PoolAdjustSolveOutput;
  /** worker 里传 filterByPoolBattery */
  precheck: (
    params: CalcParams,
    candidates: SolutionResult[],
  ) => PoolAdjustPrecheckOutput;
  /** 缺省 buildSudokuDecisionMatrix */
  build?: (
    kept: SolutionResult[],
    secondaryId?: string | null,
  ) => SudokuDecisionMatrix;

  now?: () => number;
}

export interface PoolAdjustOptions {
  /** 相对链开始的预算（ms），缺省 POOL_ADJUST_BUDGET_MS */
  timeoutMs?: number;
  /** 绝对截止时间（now() 口径）；给了就优先于 timeoutMs */
  deadline?: number;
  /** 指定调整哪个池；缺省取第一个启用池 */
  poolIndex?: number;
}

export interface PoolAdjustChainResult {
  result: SudokuDecisionMatrix;
  /** 采用那次尝试的预检报告；未找到解时为初次求解的报告（供诊断给富余提示） */
  report: PoolPrecheckReport | null;
  wasteRelax?: WasteRelaxInfo;
  poolAdjust: PoolAdjustInfo;
  trace: PoolAdjustAttempt[];
  /** 是否进入了调整链 */
  triggered: boolean;
  /** 链全部走完仍无解 */
  exhausted?: boolean;
  timedOut?: boolean;
  /** 超时时最后完成的一次尝试 */
  lastStep?: PoolAdjustAttempt | null;

  error?: string;
}

// ── 工具函数 ──────────────────────────────────────────────────────

/** 投料量 → 整数十分位（≤0 / 非法 → 0）；与 poolFeedSplit 同口径 */
export function toRateTenths(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n * 10 : 0;
}

const tenthsToRate = (t: number) => t / 10;

/**
 * 限幅**已经折算成十分位**的档位（不是把个/分再换算一次）。
 * 在构造步骤数组前收敛，避免异常大输入产生超长数组。
 */
function clampAdjustTenths(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n;
}

/** 求解器实际生效的冗余上限 = max(1200, params.maxWaste) */
export function effectiveMaxWaste(params: CalcParams): number {
  const user = Number(params?.maxWaste);
  return Math.max(
    GAME_CONFIG.solver.maxWaste,
    Number.isFinite(user) ? user : 0,
  );
}

export function poolUpMaxTenths(params: CalcParams, poolIndex: number): number {
  const cfg = poolIndex >= 0 ? params?.oscPools?.[poolIndex] : undefined;
  if (!cfg?.fuelId || cfg.fuelId === "none") return 0;
  const fuel = resolveFuel(cfg.fuelId, params.fuelOverrides);
  const { fullSpeedPerMin } = splitPoolFeedForFuel(fuel, 0);
  if (!(fullSpeedPerMin > 0)) return 0;
  const rate = Math.max(0, Number(cfg?.maxPerMin) || 0);
  return Math.floor(
    (Math.floor(rate / fullSpeedPerMin) + 1) * fullSpeedPerMin * 10 + 1e-9,
  );
}

/** Lower only the remainder, preserving already configured full-speed pools. */
function poolDownMinTenths(params: CalcParams, poolIndex: number): number {
  const cfg = params.oscPools?.[poolIndex];
  const fuel = resolveFuel(cfg?.fuelId ?? "none", params.fuelOverrides);
  const split = splitPoolFeedForFuel(fuel, cfg?.maxPerMin);
  return Math.min(
    split.rateTenths,
    Math.ceil(split.residentPerMin * 10 - 1e-9),
  );
}

function isPoolActive(cfg: OscPoolConfig | null | undefined): boolean {
  if (!cfg || cfg.enabled === false) return false;
  if (!cfg.fuelId || cfg.fuelId === "none") return false;
  return toRateTenths(cfg.maxPerMin) > 0;
}

/** 调整目标：第一个启用的池；没有返回 -1 */
export function findAdjustTargetPool(params: CalcParams): number {
  const pools = Array.isArray(params?.oscPools) ? params.oscPools : [];
  return pools.findIndex((cfg) => isPoolActive(cfg));
}

function hasOtherActivePool(params: CalcParams, poolIndex: number): boolean {
  const pools = Array.isArray(params?.oscPools) ? params.oscPools : [];
  return pools.some((cfg, i) => i !== poolIndex && isPoolActive(cfg));
}

function withPoolRate(
  params: CalcParams,
  poolIndex: number,
  tenths: number,
  maxWaste: number,
): CalcParams {
  const pools = (params.oscPools ?? []).map((cfg) => (cfg ? { ...cfg } : cfg));
  const cfg = pools[poolIndex];
  pools[poolIndex] =
    tenths > 0
      ? { ...cfg, maxPerMin: tenthsToRate(tenths) }
      : { ...cfg, maxPerMin: 0, enabled: false };
  return { ...params, maxWaste, oscPools: pools };
}

/** 把调整信息挂到方案与决策盘格子上（同一对象重复赋值无副作用） */
function attachAdjust(
  result: SudokuDecisionMatrix,
  poolAdjust: PoolAdjustInfo,
  wasteRelax: WasteRelaxInfo | undefined,
): void {
  const tag = (s: unknown) => {
    if (!s || typeof s !== "object") return;
    const rec = s as Record<string, unknown>;
    rec.poolAdjust = poolAdjust;
    if (wasteRelax) rec.wasteRelax = wasteRelax;
  };
  for (const s of result.solutions ?? []) tag(s);
  const grid = (result as { matrix?: unknown }).matrix;
  if (!Array.isArray(grid)) return;
  for (const row of grid) {
    if (Array.isArray(row)) for (const cell of row) tag(cell);
  }
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

// ── 主流程 ────────────────────────────────────────────────────────

interface PlannedStep {
  kind: Exclude<PoolAdjustAttemptKind, "initial">;
  maxWaste: number;
  tenths: number;
}

export function planPoolAdjustSteps(
  base: number,
  fromTenths: number,
  upMaxTenths: number,
  downMinTenths = 0,
): PlannedStep[] {
  const from = clampAdjustTenths(fromTenths);
  const upMax = clampAdjustTenths(upMaxTenths);
  const downMin = Math.min(from, clampAdjustTenths(downMinTenths));
  const steps: PlannedStep[] = [];
  for (const tier of MAX_WASTE_RELAX_TIERS_W) {
    if (base < tier) {
      steps.push({ kind: "wasteRelax", maxWaste: tier, tenths: from });
    }
  }
  for (
    let t = Math.ceil(from) - 1;
    t >= downMin && steps.length < 102;
    t -= 1
  ) {
    steps.push({ kind: "down", maxWaste: base, tenths: t });
  }
  if (
    from > downMin &&
    !steps.some((s) => s.kind === "down" && s.tenths === downMin)
  )
    steps.push({ kind: "down", maxWaste: base, tenths: downMin });
  for (let t = Math.floor(from) + 1; t <= upMax && steps.length < 202; t += 1) {
    steps.push({ kind: "up", maxWaste: base, tenths: t });
  }
  return steps;
}

export function solveWithPoolAdjustChain(
  params: CalcParams,
  deps: PoolAdjustDeps,
  options: PoolAdjustOptions = {},
): PoolAdjustChainResult {
  const now = deps.now ?? Date.now;
  const build = deps.build ?? buildSudokuDecisionMatrix;
  const trace: PoolAdjustAttempt[] = [];
  const startedAt = now();
  const deadline = Number.isFinite(options.deadline)
    ? (options.deadline as number)
    : startedAt +
      (Number.isFinite(options.timeoutMs) && (options.timeoutMs as number) > 0
        ? (options.timeoutMs as number)
        : POOL_ADJUST_BUDGET_MS);

  const base = effectiveMaxWaste(params);
  const poolIndex = Number.isInteger(options.poolIndex)
    ? (options.poolIndex as number)
    : findAdjustTargetPool(params);
  const targetCfg = poolIndex >= 0 ? params.oscPools?.[poolIndex] : undefined;
  const fromTenths = isPoolActive(targetCfg)
    ? toRateTenths(targetCfg?.maxPerMin)
    : 0;
  const fromPerMin = tenthsToRate(fromTenths);

  const runAttempt = (
    kind: PoolAdjustAttemptKind,
    p: CalcParams,
    maxWaste: number,
    tenths: number,
    doPrecheck: boolean,
    failOpenPrecheck: boolean,
  ) => {
    const out = deps.solve(p, {
      kind,
      maxWaste,
      rateTenths: tenths,
      poolIndex,
    });
    const candidates = Array.isArray(out?.candidates) ? out.candidates : [];
    let kept = candidates;
    let report: PoolPrecheckReport | null = null;
    if (doPrecheck) {
      try {
        const f = deps.precheck(p, candidates);
        kept = Array.isArray(f?.kept) ? f.kept : candidates;
        report = f?.report ?? null;
      } catch (e) {
        if (!failOpenPrecheck) throw e;
        kept = [];
        report = null;
      }
    }
    const result = build(kept, out?.secondaryId);
    for (const sol of result.solutions) sol.effectiveParams = p;
    const entry: PoolAdjustAttempt = {
      index: trace.length + 1,
      kind,
      maxWaste,
      ratePerMin: tenthsToRate(tenths),
      rateTenths: tenths,
      candidatesBefore: candidates.length,
      candidatesAfter: kept.length,
      prechecked: doPrecheck,
      solutions: result?.solutions?.length ?? 0,
      elapsedMs: now() - startedAt,
    };
    trace.push(entry);
    return { result, report, candidates, kept, entry };
  };

  const initial = runAttempt("initial", params, base, fromTenths, true, true);
  const unchanged: PoolAdjustInfo = {
    direction: "none",
    fromPerMin,
    toPerMin: fromPerMin,
  };
  const original = (
    extra: Partial<PoolAdjustChainResult>,
  ): PoolAdjustChainResult => ({
    result: initial.result,
    report: initial.report,
    poolAdjust: { ...unchanged },
    trace,
    triggered: false,
    ...extra,
  });

  const prunedAll = initial.result.solutions.length === 0;
  if (poolIndex < 0 || fromTenths <= 0 || !prunedAll) {
    return original({});
  }

  try {
    const steps = planPoolAdjustSteps(
      base,
      fromTenths,
      poolUpMaxTenths(params, poolIndex),
      poolDownMinTenths(params, poolIndex),
    );
    const skipPrecheckAtZero = !hasOtherActivePool(params, poolIndex);
    for (const step of steps) {
      if (now() >= deadline) {
        return original({
          triggered: true,
          timedOut: true,
          lastStep: trace[trace.length - 1] ?? null,
        });
      }
      const p =
        step.kind === "wasteRelax"
          ? { ...params, maxWaste: step.maxWaste }
          : withPoolRate(params, poolIndex, step.tenths, step.maxWaste);
      const doPrecheck = !(step.tenths === 0 && skipPrecheckAtZero);
      const r = runAttempt(
        step.kind,
        p,
        step.maxWaste,
        step.tenths,
        doPrecheck,
        false,
      );
      if ((r.result?.solutions?.length ?? 0) === 0) continue;

      const toPerMin = tenthsToRate(step.tenths);
      const poolAdjust: PoolAdjustInfo =
        step.kind === "up"
          ? {
              direction: "up",
              fromPerMin,
              toPerMin,
              requiredActualRatePerMin: toPerMin,
            }
          : {
              direction: step.kind === "down" ? "down" : "none",
              fromPerMin,
              toPerMin,
            };
      const wasteRelax =
        step.kind === "wasteRelax" ? { base, used: step.maxWaste } : undefined;
      try {
        attachAdjust(r.result, poolAdjust, wasteRelax);
      } catch {
        // 挂标签失败不影响结果本身
      }
      return {
        result: r.result,
        report: r.report,
        ...(wasteRelax ? { wasteRelax } : {}),
        poolAdjust,
        trace,
        triggered: true,
      };
    }
    return original({ triggered: true, exhausted: true });
  } catch (e) {
    return original({ triggered: true, error: errorText(e) });
  }
}
