/**
 * 渐进式搜索的共享预算判定，不负责调度、启动 worker 或改写原调整链。
 * 调用方把已经发生的尝试次数带入；本模块绝不重置时限或 attempt 额度。
 */
import {
  POOL_ADJUST_ATTEMPT_LIMIT,
  POOL_ADJUST_BUDGET_MS,
} from "./poolAdjustChain";

export type SearchBudgetStopReason =
  | "invalid_budget"
  | "deadline"
  | "attempt_limit"
  | null;

export interface SearchBudgetStatus {
  canContinue: boolean;
  remainingMs: number;
  remainingAttempts: number;
  reason: SearchBudgetStopReason;
}

export interface SearchBudgetQuery {
  /** 已发生的尝试数，必须包括初次求解 */
  usedAttempts: number;
  /** 整轮搜索共享的绝对 epoch 毫秒截止点 */
  deadline: number;
  /** 测试可注入单调时钟；默认 Date.now */
  now?: () => number;
}

function stopped(
  reason: Exclude<SearchBudgetStopReason, null>,
): SearchBudgetStatus {
  return {
    canContinue: false,
    remainingMs: 0,
    remainingAttempts: 0,
    reason,
  };
}

function validEpoch(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

/** 只有已知有效起点才创建共享截止点；异常值返回关闭预算，不能延伸到无限期。 */
export function createSearchDeadline(startedAtEpochMs: number): number {
  if (!validEpoch(startedAtEpochMs)) return 0;
  const deadline = startedAtEpochMs + POOL_ADJUST_BUDGET_MS;
  return Number.isSafeInteger(deadline) ? deadline : 0;
}

export function readSearchBudget(query: SearchBudgetQuery): SearchBudgetStatus {
  if (
    !Number.isSafeInteger(query.usedAttempts) ||
    query.usedAttempts < 0 ||
    !validEpoch(query.deadline)
  ) {
    return stopped("invalid_budget");
  }

  let now: number;
  try {
    now = query.now ? query.now() : Date.now();
  } catch {
    return stopped("invalid_budget");
  }
  if (!validEpoch(now)) return stopped("invalid_budget");

  const remainingAttempts = Math.max(
    0,
    POOL_ADJUST_ATTEMPT_LIMIT - query.usedAttempts,
  );
  const remainingMs = Math.max(0, query.deadline - now);
  if (remainingAttempts === 0) {
    return {
      canContinue: false,
      remainingMs,
      remainingAttempts: 0,
      reason: "attempt_limit",
    };
  }
  if (remainingMs === 0) {
    return {
      canContinue: false,
      remainingMs: 0,
      remainingAttempts,
      reason: "deadline",
    };
  }
  return {
    canContinue: true,
    remainingMs,
    remainingAttempts,
    reason: null,
  };
}
