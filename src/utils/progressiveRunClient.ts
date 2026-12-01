/**
 * App 侧的单轮渐进接收器：先交付首解，直到真正完成才结清。
 * 只处理已有 worker 协议，不搜索、不复制矩阵排序、不解除任何共享预算。
 */

import { buildCandidateSignature } from "./candidateSignature";
import type {
  PoolAdjustSummary,
  WorkerResponse,
} from "./factoryDesigner.worker";
import { POOL_ADJUST_ATTEMPT_LIMIT } from "./poolAdjustChain";
import type { PoolPrecheckReport } from "./poolBatteryPrecheck";
import {
  isSnapshotConsistent,
  mergeProgressiveDelta,
  type ProgressiveDecisionSnapshot,
  type ProgressiveMatrixChange,
} from "./progressiveMatrix";
import type { ProgressiveCompleteReason } from "./progressiveSearch";
import type { SearchBudgetStatus } from "./progressiveSearchBudget";

export interface ProgressiveRunSnapshot extends ProgressiveDecisionSnapshot {
  poolPrecheck: PoolPrecheckReport | null;
  poolAdjust: PoolAdjustSummary | null;
  attemptsUsed: number;
  budget?: SearchBudgetStatus;
  reason: ProgressiveCompleteReason | null;
  elapsedMs?: number;
  secondaryId?: string | null;
  /** 已交付首解之后的错误/扩展异常；不能据此清空这批有效结果。 */
  error?: string;
}

export interface ProgressiveReception {
  kind: "first_result" | "update_result" | "complete" | "unchanged";
  snapshot: ProgressiveRunSnapshot | null;
}

export class ProgressiveClientError extends Error {
  readonly recoverable: boolean;

  constructor(message: string, recoverable: boolean) {
    super(message);
    this.name = "ProgressiveClientError";
    this.recoverable = recoverable;
  }
}

interface TracedMessage {
  attemptsUsed: number;
  budget: SearchBudgetStatus;
}

type CompletePayload = Extract<
  WorkerResponse,
  { type: "result" | "first_result" | "search_complete" }
>;

function verifyMeta(message: TracedMessage): void {
  if (
    !Number.isSafeInteger(message.attemptsUsed) ||
    message.attemptsUsed < 0 ||
    !Number.isFinite(message.budget?.remainingMs) ||
    message.budget.remainingMs < 0 ||
    !Number.isSafeInteger(message.budget?.remainingAttempts) ||
    message.budget.remainingAttempts < 0 ||
    message.attemptsUsed > POOL_ADJUST_ATTEMPT_LIMIT ||
    message.budget.remainingAttempts > POOL_ADJUST_ATTEMPT_LIMIT ||
    (message.budget.remainingAttempts === 0 && message.budget.canContinue) ||
    (message.budget.remainingMs === 0 && message.budget.canContinue) ||
    typeof message.budget.canContinue !== "boolean"
  ) {
    throw new Error("渐进批次包含非法预算计数");
  }
}

function selectionIndex(payload: CompletePayload): number {
  const preferred = payload.defaultSelection;
  const candidate = preferred
    ? payload.matrix[preferred.row]?.[preferred.col]
    : null;
  const index = candidate ? payload.solutions.indexOf(candidate) : 0;
  return candidate && index < 0 ? -1 : index;
}

/**
 * 每次接收使用当前最新快照，不允许旧消息生成另一个被误认为新轮次的预算。
 * hasFirstResult 是生产端事实，不是“可能找到”的加载承诺。
 */
export function createProgressiveRunClient() {
  let snapshot: ProgressiveRunSnapshot | null = null;
  let finished = false;

  const unchanged = (): ProgressiveReception => ({
    kind: "unchanged",
    snapshot,
  });

  const fail = (message: string): never => {
    finished = true;
    throw new ProgressiveClientError(message, Boolean(snapshot));
  };

  const receive = (
    payload: WorkerResponse,
    selectedIndex?: number,
  ): ProgressiveReception => {
    // 迟到的结果不能重新打开已结束的一轮；错误消息同样不能覆盖它。
    if (finished) return unchanged();

    try {
      if (payload.type === "error") {
        if (payload.recoverable && snapshot) {
          snapshot = {
            ...snapshot,
            reason: "error",
            error: payload.message,
          };
          finished = true;
          return { kind: "complete", snapshot };
        }
        return fail(payload.message);
      }

      if (payload.type === "result") {
        snapshot = adopt(payload, null, false);
        snapshot = {
          ...snapshot,
          reason: snapshot.solutions.length === 0 ? "no_solution" : "complete",
        };
        finished = true;
        return { kind: "complete", snapshot };
      }

      verifyMeta(payload);
      if (payload.type === "first_result") {
        if (snapshot) return unchanged();
        snapshot = adopt(payload, null, true);
        return { kind: "first_result", snapshot };
      }

      if (payload.type === "update_result") {
        const previous = snapshot;
        if (!previous || previous.solutions.length === 0) {
          return fail("没有首个有效结果就收到了扩展增量");
        }
        const merged = mergeProgressiveDelta(
          {
            ...previous,
            selectedIndex: selectedIndex ?? previous.selectedIndex,
          },
          payload.changes,
          payload.secondaryId ?? previous.secondaryId,
        );
        if (!merged.changed) {
          if (merged.reason !== "no_effective_change") {
            return fail(`扩展增量被拒绝：${merged.reason ?? "无效批次"}`);
          }
          return unchanged();
        }
        snapshot = {
          ...previous,
          matrix: merged.matrix,
          solutions: merged.solutions,
          selectedIndex: merged.selectedIndex,
          defaultSelection: merged.defaultSelection,
          attemptsUsed: payload.attemptsUsed,
          budget: payload.budget,
          ...(payload.secondaryId !== undefined
            ? { secondaryId: payload.secondaryId }
            : {}),
        };
        return { kind: "update_result", snapshot };
      }

      // 真正的完成点：若某批 update 未送达，最终完整状态仍只能通过受限 delta 合入。
      if (snapshot && !payload.hasFirstResult) {
        return fail("结束消息与已交付首解矛盾，不能拿空结果覆盖首解");
      }
      if (
        !snapshot &&
        payload.hasFirstResult &&
        payload.solutions.length === 0
      ) {
        return fail("结束消息声称有首解，但没有提供有效候选");
      }

      if (!snapshot) {
        snapshot = adopt(payload, payload.reason, false);
      } else {
        const changes = finalChanges(snapshot, payload);
        const merged = mergeProgressiveDelta(
          {
            ...snapshot,
            selectedIndex: selectedIndex ?? snapshot.selectedIndex,
          },
          changes,
          payload.secondaryId ?? snapshot.secondaryId,
        );
        if (!merged.changed && merged.reason !== "no_effective_change") {
          return fail(`完成状态无法安全合并：${merged.reason}`);
        }
        if (merged.changed) {
          snapshot = {
            ...snapshot,
            matrix: merged.matrix,
            solutions: merged.solutions,
            selectedIndex: merged.selectedIndex,
            defaultSelection: merged.defaultSelection,
          };
        }
      }
      snapshot = {
        ...snapshot,
        poolPrecheck: payload.poolPrecheck ?? snapshot.poolPrecheck,
        poolAdjust: payload.poolAdjust ?? snapshot.poolAdjust,
        attemptsUsed: payload.attemptsUsed,
        budget: payload.budget,
        reason: payload.reason,
        elapsedMs: payload.elapsedMs,
        ...(payload.secondaryId !== undefined
          ? { secondaryId: payload.secondaryId }
          : {}),
        ...(payload.error ? { error: payload.error } : {}),
      };
      finished = true;
      return { kind: "complete", snapshot };
    } catch (caught) {
      if (caught instanceof ProgressiveClientError) throw caught;
      const message = caught instanceof Error ? caught.message : String(caught);
      return fail(message);
    }
  };

  const adopt = (
    payload: CompletePayload,
    reason: ProgressiveCompleteReason | null,
    progressive: boolean,
  ): ProgressiveRunSnapshot => {
    const selectedIndex = selectionIndex(payload);
    const base: ProgressiveDecisionSnapshot = {
      matrix: payload.matrix,
      solutions: payload.solutions,
      defaultSelection: payload.defaultSelection,
      selectedIndex,
    };
    if (base.solutions.length === 0 && progressive) {
      return fail("first_result 没有携带有效首解");
    }
    if (!isSnapshotConsistent(base)) {
      return fail("收到的结果矩阵、方案数量或对象引用不一致");
    }
    const attemptsUsed = payload.type === "result" ? 0 : payload.attemptsUsed;
    return {
      ...base,
      poolPrecheck: payload.poolPrecheck ?? null,
      poolAdjust: payload.poolAdjust ?? null,
      attemptsUsed,
      ...(payload.type === "result" ? {} : { budget: payload.budget }),
      reason,
      ...(payload.type === "search_complete"
        ? { elapsedMs: payload.elapsedMs }
        : {}),
      ...(payload.secondaryId !== undefined
        ? { secondaryId: payload.secondaryId }
        : {}),
    };
  };

  return {
    receive,
    snapshot: () => snapshot,
    isFinished: () => finished,
    hasValidResult: () => Boolean(snapshot && snapshot.solutions.length > 0),
  };
}

function finalChanges(
  current: ProgressiveDecisionSnapshot,
  payload: Extract<WorkerResponse, { type: "search_complete" }>,
): ProgressiveMatrixChange[] {
  // 凭完成消息中的空格不能删去先前已交付的首解；每批仍以物理矩阵容量为上限。
  const changes: ProgressiveMatrixChange[] = [];
  for (let row = 0; row < payload.matrix.length; row += 1) {
    for (let col = 0; col < (payload.matrix[row]?.length ?? 0); col += 1) {
      const solution = payload.matrix[row]?.[col];
      if (!solution || current.solutions.length === 0) continue;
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
