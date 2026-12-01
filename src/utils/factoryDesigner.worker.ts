import type {
  CalcParams,
  PoolAdjustTraceStep,
  SolutionResult,
} from "../types/calc";
import type { DecisionMatrixGrid, MatrixSelection } from "../types/matrix";
import { buildSudokuDecisionMatrix } from "./decisionMatrix";
import { FactoryDesigner } from "./FactoryDesigner";
import {
  type PoolAdjustAttempt,
  type PoolAdjustChainResult,
  solveWithPoolAdjustChain,
} from "./poolAdjustChain";
import {
  attachPoolAdjust,
  filterByPoolBattery,
  type PoolPrecheckReport,
} from "./poolBatteryPrecheck";
import type { ProgressiveMatrixChange } from "./progressiveMatrix";
import {
  type ProgressiveCompleteReason,
  type ProgressiveEventMap,
  runProgressiveSearch,
} from "./progressiveSearch";
import type { SearchBudgetStatus } from "./progressiveSearchBudget";

export type WorkerRequest =
  | {
      type: "solve";
      params: CalcParams;
      /** 旧调用缺省：保持单次 result；只有显式开启才交付渐进阶段。 */
      progressive?: boolean;
    }
  | { type: "cancel" };

export type PoolAdjustOutcome = "exhausted" | "timeout";

/** 调度链摘要（诊断弹窗用）；没进调整链时 worker 回传 null */
export interface PoolAdjustSummary {
  triggered: true;
  trace: PoolAdjustTraceStep[];
  outcome?: PoolAdjustOutcome;
  stoppedAtStep?: number;
  requiredSurplusW?: number;
  error?: string;
}

interface WorkerResultBase {
  solutions: SolutionResult[];
  matrix: DecisionMatrixGrid;
  defaultSelection: MatrixSelection | null;
  poolPrecheck?: PoolPrecheckReport | null;
  poolAdjust?: PoolAdjustSummary | null;
  secondaryId?: string | null;
}

export type WorkerResponse =
  | (WorkerResultBase & { type: "result" })
  | (WorkerResultBase & {
      type: "first_result";
      attemptsUsed: number;
      budget: SearchBudgetStatus;
    })
  | (WorkerResultBase & {
      type: "search_complete";
      reason: ProgressiveCompleteReason;
      attemptsUsed: number;
      hasFirstResult: boolean;
      elapsedMs: number;
      budget: SearchBudgetStatus;
      error?: string;
    })
  | {
      type: "update_result";
      changes: readonly ProgressiveMatrixChange[];
      secondaryId?: string | null;
      attemptsUsed: number;
      budget: SearchBudgetStatus;
    }
  | {
      type: "error";
      message: string;
      /** 首个有效解已经交付时，扩展错误也必须保留它。 */
      recoverable?: boolean;
    };

let cancelRequested = false;

function toTraceSteps(trace: PoolAdjustAttempt[]): PoolAdjustTraceStep[] {
  const steps: PoolAdjustTraceStep[] = [];
  for (const attempt of trace) {
    if (attempt.kind === "initial") continue;
    steps.push({
      kind: attempt.kind,
      maxWaste: attempt.maxWaste,
      ratePerMin: attempt.ratePerMin,
      before: attempt.candidatesBefore,
      after: attempt.candidatesAfter,
    });
  }
  return steps;
}

function summarizePoolAdjust(
  chain: PoolAdjustChainResult,
): PoolAdjustSummary | null {
  if (!chain.triggered) return null;
  const trace = toTraceSteps(chain.trace);
  const outcome: PoolAdjustOutcome | undefined = chain.timedOut
    ? "timeout"
    : chain.exhausted
      ? "exhausted"
      : undefined;
  const required = Number(chain.report?.requiredWaste);
  const summary: PoolAdjustSummary = { triggered: true, trace };
  if (outcome) summary.outcome = outcome;
  if (outcome === "timeout") summary.stoppedAtStep = Math.max(1, trace.length);
  if (Number.isFinite(required) && required > 0) {
    summary.requiredSurplusW = Math.ceil(required);
  }
  if (chain.error) summary.error = chain.error;
  return summary;
}

function solveInitial(
  params: CalcParams,
  deadline?: number,
): PoolAdjustChainResult {
  const dependencies = {
    solve: (p: CalcParams) => {
      const designer = new FactoryDesigner(p);
      return {
        candidates: designer.solveCandidates(),
        secondaryId: designer.secondaryFuel?.id,
      };
    },
    precheck: filterByPoolBattery,
  };
  return deadline === undefined
    ? solveWithPoolAdjustChain(params, dependencies)
    : solveWithPoolAdjustChain(params, dependencies, { deadline });
}

function snapshotOf(chain: PoolAdjustChainResult): WorkerResultBase {
  const poolAdjust = summarizePoolAdjust(chain);
  if (poolAdjust && chain.result.solutions.length > 0) {
    attachPoolAdjust(chain.result, {
      poolAdjustTrace: poolAdjust.trace,
      requiredSurplusW: poolAdjust.requiredSurplusW,
    });
  }
  return {
    solutions: chain.result.solutions,
    matrix: chain.result.matrix,
    defaultSelection: chain.result.defaultSelection,
    poolPrecheck: chain.report,
    poolAdjust,
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function reportError(message: unknown, recoverable: boolean): void {
  self.postMessage({
    type: "error",
    message: errorText(message),
    recoverable,
  } satisfies WorkerResponse);
}

/** 普通调用的行为和消息保持原样；新协议只能由显式 progressive=true 进入。 */
function runLegacySolve(params: CalcParams): void {
  try {
    const result = snapshotOf(solveInitial(params));
    self.postMessage({ type: "result", ...result } satisfies WorkerResponse);
  } catch (error) {
    reportError(error, false);
  }
}

async function runProgressive(params: CalcParams): Promise<void> {
  let firstDelivered = false;
  let base: PoolAdjustChainResult | undefined;
  let baseSnapshot: WorkerResultBase = {
    ...buildSudokuDecisionMatrix([]),
    poolPrecheck: null,
    poolAdjust: null,
  };
  let secondaryId: string | null | undefined;

  const emit = <K extends keyof ProgressiveEventMap>(
    type: K,
    data: ProgressiveEventMap[K],
  ) => {
    if (type === "first_result") {
      const event = data as ProgressiveEventMap["first_result"];
      self.postMessage({
        type: "first_result",
        ...baseSnapshot,
        attemptsUsed: event.attemptsUsed,
        budget: event.budget,
      } satisfies WorkerResponse);
      firstDelivered = true;
      return;
    }
    const event = data as ProgressiveEventMap["update_result"];
    self.postMessage({
      type: "update_result",
      changes: event.changes,
      attemptsUsed: event.attemptsUsed,
      budget: event.budget,
      secondaryId: event.secondaryId,
    } satisfies WorkerResponse);
  };

  try {
    const summary = await runProgressiveSearch(
      params,
      {
        start: (params, deadline) => {
          base = solveInitial(params, deadline);
          baseSnapshot = snapshotOf(base);
          return base;
        },
        solveVariant: (variantParams) => {
          const designer = new FactoryDesigner(variantParams);
          secondaryId = designer.secondaryFuel?.id;
          return {
            candidates: designer.solveCandidates(),
            secondaryId,
          };
        },
        precheck: (p, candidates) => filterByPoolBattery(p, candidates),
        shouldCancel: () => cancelRequested,
        now: Date.now,
        yieldToHost: () =>
          new Promise<void>((resolve) => setTimeout(resolve, 0)),
      },
      emit,
    );

    self.postMessage({
      type: "search_complete",
      solutions: summary.solutions,
      matrix: summary.matrix,
      defaultSelection: summary.defaultSelection,
      poolPrecheck: base?.report ?? baseSnapshot?.poolPrecheck ?? null,
      poolAdjust:
        baseSnapshot?.poolAdjust ?? (base ? summarizePoolAdjust(base) : null),
      secondaryId,
      reason: summary.reason,
      attemptsUsed: summary.attemptsUsed,
      hasFirstResult: summary.hasFirstResult,
      elapsedMs: summary.elapsedMs,
      budget: summary.budget,
      ...(summary.error ? { error: summary.error } : {}),
    } satisfies WorkerResponse);
  } catch (error) {
    reportError(error, firstDelivered);
  }
}

self.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const request = event.data;
  if (request.type === "cancel") {
    cancelRequested = true;
    return;
  }
  if (request.type === "solve") {
    cancelRequested = false;
    if (request.progressive === true) {
      void runProgressive(request.params).catch((error) =>
        reportError(error, false),
      );
    } else {
      runLegacySolve(request.params);
    }
  }
};
