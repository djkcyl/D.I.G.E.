/**
 * 先完成现有首轮链并交付首个有效解，再按有限变体顺序扩展。
 * 一次同步 FactoryDesigner 求解不能从内部被中断；取消在尝试之间检查，
 * 己交付结果不能因超时、扩展异常或预算耗尽而被替换成空矩阵。
 */
import type { CalcParams, SolutionResult } from "../types/calc";
import type { SudokuDecisionMatrix } from "../types/matrix";
import { buildCandidateSignature } from "./candidateSignature";
import { buildSudokuDecisionMatrix } from "./decisionMatrix";
import type {
  PoolAdjustAttemptKind,
  PoolAdjustChainResult,
} from "./poolAdjustChain";
import {
  mergeProgressiveDelta,
  type ProgressiveDecisionSnapshot,
  type ProgressiveMatrixChange,
} from "./progressiveMatrix";
import {
  createSearchDeadline,
  readSearchBudget,
  type SearchBudgetStatus,
} from "./progressiveSearchBudget";
import {
  type ProgressiveVariant,
  planProgressiveVariants,
} from "./progressiveSearchPlan";

export type ProgressiveCompleteReason =
  | "complete"
  | "no_solution"
  | "deadline"
  | "attempt_limit"
  | "invalid_budget"
  | "cancelled"
  | "error";

export interface ProgressiveAttemptContext {
  kind: "expand";
  sourceKind: Exclude<PoolAdjustAttemptKind, "initial">;
  poolIndex: number;
  rateTenths: number;
  maxWaste: number;
}

export interface ProgressiveSolveOutput {
  candidates: SolutionResult[];
  secondaryId?: string | null;
}

export interface ProgressivePrecheckOutput {
  kept: SolutionResult[];
}

export interface ProgressiveSearchDependencies {
  /** 直接复用原 solveWithPoolAdjustChain，初次求解与所有重试使用该同一个绝对 deadline。 */
  start: (params: CalcParams, deadline: number) => PoolAdjustChainResult;
  solveVariant: (
    params: CalcParams,
    variant: ProgressiveVariant,
    context: ProgressiveAttemptContext,
  ) => ProgressiveSolveOutput;
  precheck: (
    params: CalcParams,
    candidates: SolutionResult[],
  ) => ProgressivePrecheckOutput;
  shouldCancel?: () => boolean;
  yieldToHost?: () => Promise<void>;
  now?: () => number;
}

export interface ProgressiveEventMap {
  first_result: {
    chain: PoolAdjustChainResult;
    attemptsUsed: number;
    budget: SearchBudgetStatus;
  };
  update_result: {
    changes: readonly ProgressiveMatrixChange[];
    secondaryId?: string | null;
    attemptsUsed: number;
    budget: SearchBudgetStatus;
  };
}

export interface ProgressiveResult extends SudokuDecisionMatrix {
  selectedIndex: number;
  attemptsUsed: number;
  hasFirstResult: boolean;
  reason: ProgressiveCompleteReason;
  budget: SearchBudgetStatus;
  elapsedMs: number;
  error?: string;
}

function stateFromBase(
  chain: PoolAdjustChainResult,
): ProgressiveDecisionSnapshot {
  const preferred = chain.result.defaultSelection;
  const candidate = preferred
    ? (chain.result.matrix[preferred.row]?.[preferred.col] ?? undefined)
    : undefined;
  const selected = candidate ? chain.result.solutions.indexOf(candidate) : -1;
  return {
    ...chain.result,
    selectedIndex: selected >= 0 ? selected : 0,
  };
}

function difference(
  current: ProgressiveDecisionSnapshot,
  next: SudokuDecisionMatrix,
): ProgressiveMatrixChange[] {
  const changes: ProgressiveMatrixChange[] = [];
  for (let row = 0; row < next.matrix.length; row += 1) {
    for (let col = 0; col < (next.matrix[row]?.length ?? 0); col += 1) {
      const solution = next.matrix[row]?.[col];
      if (!solution) continue;
      const previous = current.matrix[row]?.[col];
      const signature = buildCandidateSignature(solution);
      if (previous && buildCandidateSignature(previous) === signature) continue;
      changes.push({
        row: row as ProgressiveMatrixChange["row"],
        col: col as ProgressiveMatrixChange["col"],
        signature,
        solution,
      });
    }
  }
  return changes;
}

function reasonOf(
  status: SearchBudgetStatus,
): ProgressiveCompleteReason | null {
  if (status.canContinue) return null;
  return status.reason ?? "invalid_budget";
}

/**
 * 发送 first_result、必要 update_result，并以一个受限 summary 收尾。
 * 不持有 worker、新建线程或扩大 FactoryDesigner 搜索空间。
 */
export async function runProgressiveSearch(
  params: CalcParams,
  deps: ProgressiveSearchDependencies,
  emit: <K extends keyof ProgressiveEventMap>(
    type: K,
    payload: ProgressiveEventMap[K],
  ) => void,
): Promise<ProgressiveResult> {
  const startedAt = deps.now ? deps.now() : Date.now();
  const deadline = createSearchDeadline(startedAt);
  let usedAttempts = 0;
  let state: ProgressiveDecisionSnapshot = {
    ...buildSudokuDecisionMatrix([]),
    selectedIndex: 0,
  };
  let hasFirstResult = false;
  let reason: ProgressiveCompleteReason = "complete";
  let error: string | undefined;

  const budget = (): SearchBudgetStatus =>
    readSearchBudget({ usedAttempts, deadline, now: deps.now });
  const finish = (): ProgressiveResult => {
    const rawElapsed = (deps.now ? deps.now() : Date.now()) - startedAt;
    return {
      ...state,
      attemptsUsed: usedAttempts,
      hasFirstResult,
      reason,
      budget: budget(),
      elapsedMs: Number.isFinite(rawElapsed) && rawElapsed > 0 ? rawElapsed : 0,
      ...(error ? { error } : {}),
    };
  };

  if (deps.shouldCancel?.()) {
    reason = "cancelled";
    return finish();
  }

  // 首轮函数在此定义域内保持同步；其首个有效结果不能等待扩展结束。
  const base = deps.start(params, deadline);
  state = stateFromBase(base);
  usedAttempts = base.trace.length;

  if (state.solutions.length === 0) {
    reason = "no_solution";
    return finish();
  }
  hasFirstResult = true;
  emit("first_result", {
    chain: base,
    attemptsUsed: usedAttempts,
    budget: budget(),
  });

  try {
    await deps.yieldToHost?.();
  } catch (caught) {
    reason = "error";
    error = caught instanceof Error ? caught.message : String(caught);
    return finish();
  }
  if (deps.shouldCancel?.()) {
    reason = "cancelled";
    return finish();
  }
  const startingBudget = budget();
  if (!startingBudget.canContinue) {
    reason = reasonOf(startingBudget) ?? "invalid_budget";
    return finish();
  }

  for (const variant of planProgressiveVariants(params, base)) {
    if (deps.shouldCancel?.()) {
      reason = "cancelled";
      break;
    }
    const remaining = budget();
    if (!remaining.canContinue) {
      reason = reasonOf(remaining) ?? "invalid_budget";
      break;
    }

    // 先计入一个实际开始的尝试，再做同步求解，严禁越过全局次数。
    usedAttempts += 1;
    const context: ProgressiveAttemptContext = {
      kind: "expand",
      sourceKind: variant.kind,
      poolIndex: variant.poolIndex,
      rateTenths: variant.tenths,
      maxWaste: variant.maxWaste,
    };

    try {
      const out = deps.solveVariant(variant.params, variant, context);
      const checked = deps.precheck(
        variant.params,
        Array.isArray(out.candidates) ? out.candidates : [],
      );
      const matrix = buildSudokuDecisionMatrix(
        Array.isArray(checked.kept) ? checked.kept : [],
        out.secondaryId ?? undefined,
      );
      if (matrix.solutions.length > 0) {
        for (const solution of matrix.solutions) {
          solution.effectiveParams = variant.params;
        }
        const changes = difference(state, matrix);
        if (changes.length > 0) {
          const merged = mergeProgressiveDelta(state, changes, out.secondaryId);
          if (merged.changed) {
            state = {
              matrix: merged.matrix,
              solutions: merged.solutions,
              defaultSelection: merged.defaultSelection,
              selectedIndex: merged.selectedIndex,
            };
            emit("update_result", {
              changes,
              secondaryId: out.secondaryId,
              attemptsUsed: usedAttempts,
              budget: budget(),
            });
          } else if (merged.reason !== "no_effective_change") {
            throw new Error(merged.reason ?? "矩阵合并失败");
          }
        }
      }
    } catch (caught) {
      reason = "error";
      error = caught instanceof Error ? caught.message : String(caught);
      break;
    }
    try {
      await deps.yieldToHost?.();
    } catch (caught) {
      reason = "error";
      error = caught instanceof Error ? caught.message : String(caught);
      break;
    }
    if (deps.shouldCancel?.()) {
      reason = "cancelled";
      break;
    }
  }

  return finish();
}
