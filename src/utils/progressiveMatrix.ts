/**
 * 有界矩阵增量合并：只接受少量已挑选候选，不接收无穷原始搜索输出。
 * 同一结果中的矩阵与 solutions 必须保持对象引用；跨消息靠格位和既有签名识别，
 * 不把 Worker 的 postMessage 当作跨批次的对象指针传递。
 */
import type { SolutionResult } from "../types/calc";
import {
  type BranchRowIndex,
  getWasteColumnIndex,
  MATRIX_BRANCH_MAX,
  MATRIX_COLS,
  MATRIX_ROWS,
  type MatrixSelection,
  type WasteColumnIndex,
} from "../types/matrix";
import { buildCandidateSignature } from "./candidateSignature";
import {
  buildSudokuDecisionMatrix,
  findSelectionForSolution,
} from "./decisionMatrix";

export const MAX_MATRIX_SOLUTIONS = MATRIX_ROWS * MATRIX_COLS - 1;

export interface ProgressiveMatrixChange {
  row: BranchRowIndex;
  col: WasteColumnIndex;
  signature: string;
  solution: SolutionResult;
}

export interface ProgressiveDecisionSnapshot {
  matrix: ReturnType<typeof buildSudokuDecisionMatrix>["matrix"];
  solutions: SolutionResult[];
  defaultSelection: MatrixSelection | null;
  selectedIndex: number;
}

export type ProgressiveMergeReason =
  | "delta_too_large"
  | "invalid_snapshot"
  | "invalid_slot"
  | "invalid_signature"
  | "selection_unavailable"
  | "selection_lost"
  | "no_effective_change";

export interface ProgressiveMergeResult extends ProgressiveDecisionSnapshot {
  changed: boolean;
  reason?: ProgressiveMergeReason;
}

function unchanged(
  state: ProgressiveDecisionSnapshot,
  reason: ProgressiveMergeReason,
): ProgressiveMergeResult {
  return { ...state, changed: false, reason };
}

function isValidSlot(row: number, col: number): boolean {
  if (!Number.isInteger(row) || !Number.isInteger(col)) return false;
  if (row < 0 || row >= MATRIX_ROWS || col < 0 || col >= MATRIX_COLS) {
    return false;
  }
  return !(row === MATRIX_ROWS - 1 && col === MATRIX_COLS - 1);
}

function validSolution(solution: SolutionResult | null): boolean {
  return Boolean(
    solution &&
      Number.isFinite(solution.avgPower) &&
      Number.isFinite(solution.waste) &&
      Number.isFinite(solution.baseConfig?.totalPower) &&
      Number.isInteger(solution.branchCount) &&
      solution.branchCount >= 0 &&
      solution.branchCount <= MATRIX_BRANCH_MAX,
  );
}

function belongsToSlot(
  solution: SolutionResult,
  row: BranchRowIndex,
  col: MatrixSelection["col"],
): boolean {
  return (
    Math.max(1, solution.branchCount) - 1 === row &&
    getWasteColumnIndex(solution.waste) === col
  );
}

function signatureOf(solution: SolutionResult): string | null {
  try {
    return buildCandidateSignature(solution);
  } catch {
    return null;
  }
}

export function isSnapshotConsistent(
  state: ProgressiveDecisionSnapshot,
): boolean {
  if (
    !Array.isArray(state.solutions) ||
    state.solutions.length > MAX_MATRIX_SOLUTIONS ||
    !Array.isArray(state.matrix) ||
    state.matrix.length !== MATRIX_ROWS ||
    state.matrix.some(
      (row) => !Array.isArray(row) || row.length !== MATRIX_COLS,
    )
  ) {
    return false;
  }
  const references = new Set<SolutionResult>();
  for (let row = 0 as BranchRowIndex; row < MATRIX_ROWS; row += 1) {
    for (let col = 0 as MatrixSelection["col"]; col < MATRIX_COLS; col += 1) {
      const cell = state.matrix[row]?.[col];
      if (cell == null) continue;
      if (
        !isValidSlot(row, col) ||
        !validSolution(cell) ||
        !belongsToSlot(cell, row, col) ||
        !state.solutions.includes(cell)
      ) {
        return false;
      }
      references.add(cell);
    }
  }
  return references.size === state.solutions.length;
}

interface SlotGroup {
  candidates: SolutionResult[];
  signatures: Set<string>;
}

/** 不提供从原始候选池无限追加的能力，避免绕过有界 worker / 接口预算。 */
export function mergeProgressiveDelta(
  state: ProgressiveDecisionSnapshot,
  changes: readonly ProgressiveMatrixChange[],
  secondaryId?: string | null,
): ProgressiveMergeResult {
  if (changes.length > MAX_MATRIX_SOLUTIONS) {
    return unchanged(state, "delta_too_large");
  }
  if (changes.length === 0) {
    return unchanged(state, "no_effective_change");
  }
  if (!isSnapshotConsistent(state)) {
    return unchanged(state, "invalid_snapshot");
  }

  const selectedSolution =
    state.solutions.length > 0
      ? state.solutions[state.selectedIndex]
      : undefined;
  let selectedPosition: MatrixSelection | null = null;
  if (state.solutions.length > 0) {
    if (
      !Number.isInteger(state.selectedIndex) ||
      state.selectedIndex < 0 ||
      state.selectedIndex >= state.solutions.length ||
      !selectedSolution
    ) {
      return unchanged(state, "selection_unavailable");
    }
    selectedPosition = findSelectionForSolution(state.matrix, selectedSolution);
    if (!selectedPosition) {
      return unchanged(state, "selection_unavailable");
    }
  }

  const groups = new Map<string, SlotGroup>();
  for (let row = 0 as BranchRowIndex; row < MATRIX_ROWS; row += 1) {
    for (let col = 0 as MatrixSelection["col"]; col < MATRIX_COLS; col += 1) {
      const cell = state.matrix[row]?.[col];
      if (!cell) continue;
      const signature = signatureOf(cell);
      if (!signature) return unchanged(state, "invalid_snapshot");
      groups.set(`${row}:${col}`, {
        candidates: [cell],
        signatures: new Set([signature]),
      });
    }
  }

  let hasNewSignature = false;
  for (const change of changes) {
    if (
      !isValidSlot(change.row, change.col) ||
      !validSolution(change.solution) ||
      !belongsToSlot(change.solution, change.row, change.col)
    ) {
      return unchanged(state, "invalid_slot");
    }
    const signature = signatureOf(change.solution);
    if (!signature || signature !== change.signature) {
      return unchanged(state, "invalid_signature");
    }

    const key = `${change.row}:${change.col}`;
    const group = groups.get(key) ?? {
      candidates: [],
      signatures: new Set<string>(),
    };
    if (group.signatures.has(signature)) continue;
    group.candidates.push(change.solution);
    group.signatures.add(signature);
    groups.set(key, group);
    hasNewSignature = true;
  }

  if (!hasNewSignature) {
    return unchanged(state, "no_effective_change");
  }

  // 排序、去重、纯常驻特权和废格判定全部复用现有建盘函数，不把规则复制一份。
  const built = buildSudokuDecisionMatrix(
    [...groups.values()].flatMap((group) => group.candidates),
    secondaryId ?? undefined,
  );

  let selectedIndex = state.selectedIndex;
  if (selectedPosition) {
    const selectedCell =
      built.matrix[selectedPosition.row]?.[selectedPosition.col];
    if (!selectedCell) return unchanged(state, "selection_lost");
    selectedIndex = built.solutions.indexOf(selectedCell);
    if (selectedIndex < 0) return unchanged(state, "selection_lost");
  } else {
    const initial = built.defaultSelection;
    const initialCell = initial
      ? built.matrix[initial.row]?.[initial.col]
      : null;
    selectedIndex = initialCell ? built.solutions.indexOf(initialCell) : -1;
  }

  const matrixChanged = built.matrix.some((row, rowIndex) =>
    row.some((cell, colIndex) => cell !== state.matrix[rowIndex]?.[colIndex]),
  );
  if (!matrixChanged) {
    return unchanged(state, "no_effective_change");
  }

  return {
    matrix: built.matrix,
    solutions: built.solutions,
    defaultSelection: state.defaultSelection ?? built.defaultSelection,
    selectedIndex,
    changed: true,
  };
}
