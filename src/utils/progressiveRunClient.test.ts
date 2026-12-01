import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CalcParams } from "../types/calc";
import { getWasteColumnIndex } from "../types/matrix";
import { buildCandidateSignature } from "./candidateSignature";
import {
  buildSudokuDecisionMatrix,
  compareSolutions,
  findSelectionForSolution,
} from "./decisionMatrix";
import { DEFAULT_PARAMS } from "./defaultParams";
import { FactoryDesigner } from "./FactoryDesigner";
import type { WorkerResponse } from "./factoryDesigner.worker";
import {
  isSnapshotConsistent,
  mergeProgressiveDelta,
  type ProgressiveDecisionSnapshot,
  type ProgressiveMatrixChange,
} from "./progressiveMatrix";
import {
  createProgressiveRunClient,
  ProgressiveClientError,
  type ProgressiveRunSnapshot,
} from "./progressiveRunClient";
import type { ProgressiveCompleteReason } from "./progressiveSearch";
import type { SearchBudgetStatus } from "./progressiveSearchBudget";
import { runWithSolveTimeout, SolveTimeoutError } from "./solveTimeout";

const ready: SearchBudgetStatus = {
  canContinue: true,
  remainingMs: 8000,
  remainingAttempts: 17,
  reason: null,
};
const params: CalcParams = {
  ...DEFAULT_PARAMS,
  targetPower: 7665,
  factoryRegion: "wuling",
  primaryFuelId: "wulingMid",
  autoPlanBasePools: true,
};
const factory = new FactoryDesigner(params);
const candidates = factory.solveCandidates();
const secondaryId = factory.secondaryFuel?.id;
// 初始首解只为一个已有片段；后续候选必须来自真实候选全集，不手工拼接“更优指标”。
const initialSubset = candidates.slice(0, Math.ceil(candidates.length / 2));
const base = {
  ...buildSudokuDecisionMatrix(initialSubset, secondaryId),
  poolPrecheck: null,
  poolAdjust: null,
  secondaryId,
};

function firstPayload(): Extract<WorkerResponse, { type: "first_result" }> {
  return structuredClone({
    type: "first_result",
    ...base,
    attemptsUsed: 1,
    budget: ready,
  } satisfies Extract<WorkerResponse, { type: "first_result" }>);
}

function completePayload(
  source: Omit<ProgressiveDecisionSnapshot, "selectedIndex">,
  reason: ProgressiveCompleteReason = "complete",
): Extract<WorkerResponse, { type: "search_complete" }> {
  return structuredClone({
    type: "search_complete",
    matrix: source.matrix,
    solutions: source.solutions,
    defaultSelection: source.defaultSelection,
    attemptsUsed: reason === "no_solution" ? 1 : 18,
    budget:
      reason === "no_solution"
        ? ready
        : {
            canContinue: false,
            remainingMs: 0,
            remainingAttempts: 0,
            reason: "attempt_limit",
          },
    reason,
    hasFirstResult: source.solutions.length > 0,
    elapsedMs: 8,
    poolPrecheck: null,
    poolAdjust: null,
    secondaryId,
  } satisfies Extract<WorkerResponse, { type: "search_complete" }>);
}

function firstState(client: ReturnType<typeof createProgressiveRunClient>) {
  const snapshot = client.snapshot();
  assert.ok(snapshot);
  return snapshot;
}

function aUsefulChange(): {
  oldIndex: number;
  position: { row: number; col: number };
  change: ProgressiveMatrixChange;
} {
  const initial: ProgressiveDecisionSnapshot = {
    ...base,
    selectedIndex: base.solutions.length - 1,
  };
  for (let index = 0; index < initial.solutions.length; index += 1) {
    const selected = initial.solutions[index];
    const position = findSelectionForSolution(initial.matrix, selected);
    if (!position || (position.row === 0 && position.col === 2)) continue;
    const solution = candidates.find(
      (candidate) =>
        candidate !== selected &&
        Math.max(1, candidate.branchCount) - 1 === position.row &&
        getWasteColumnIndex(candidate.waste) === position.col &&
        buildCandidateSignature(candidate) !==
          buildCandidateSignature(selected) &&
        compareSolutions(candidate, selected, secondaryId) < 0,
    );
    if (solution) {
      return {
        oldIndex: index,
        position,
        change: {
          row: position.row,
          col: position.col,
          solution,
          signature: buildCandidateSignature(solution),
        },
      };
    }
  }
  throw new Error("真实候选集中没有找到可验证的同格优选增量");
}

describe("渐进运行的接收与选择", () => {
  it("普通单次 result 仍按一次完整结果接受，不再等待额外阶段", () => {
    const client = createProgressiveRunClient();
    const receipt = client.receive(
      structuredClone({ type: "result", ...base } as WorkerResponse),
    );
    assert.equal(receipt.kind, "complete");
    const snapshot = firstState(client);
    assert.equal(snapshot.reason, "complete");
    assert.equal(snapshot.solutions.length, 8);
    assert.equal(client.isFinished(), true);
    assert.ok(isSnapshotConsistent(snapshot));
  });

  it("首解后更新同格内容，保留用户格坐标及新批次的引用关系", () => {
    const client = createProgressiveRunClient();
    client.receive(firstPayload());
    const initial = firstState(client);
    const useful = aUsefulChange();
    const update = structuredClone({
      type: "update_result",
      changes: [useful.change],
      attemptsUsed: 2,
      budget: { ...ready, remainingAttempts: 16 },
      secondaryId,
    } satisfies Extract<WorkerResponse, { type: "update_result" }>);
    const next = client.receive(update, useful.oldIndex);
    assert.equal(next.kind, "update_result");
    const snapshot = firstState(client);
    const cell = snapshot.matrix[useful.position.row]?.[useful.position.col];
    assert.ok(cell);
    assert.equal(cell, update.changes[0]?.solution);
    assert.equal(snapshot.solutions.indexOf(cell), snapshot.selectedIndex);
    assert.ok(isSnapshotConsistent(snapshot));
    assert.equal(snapshot.solutions.length, initial.solutions.length);

    const duplicate = client.receive(
      structuredClone({
        type: "update_result",
        changes: [useful.change],
        attemptsUsed: 3,
        budget: { ...ready, remainingAttempts: 15 },
        secondaryId,
      } satisfies Extract<WorkerResponse, { type: "update_result" }>),
      snapshot.selectedIndex,
    );
    assert.equal(duplicate.kind, "unchanged");
    assert.strictEqual(client.snapshot(), snapshot);
  });

  it("错误批次不会破坏已交付快照，恢复错误保留首解且正常收尾", () => {
    const client = createProgressiveRunClient();
    client.receive(firstPayload());
    const before = firstState(client);
    const change = aUsefulChange().change;
    assert.throws(
      () =>
        client.receive(
          structuredClone({
            type: "update_result",
            changes: [{ ...change, signature: "incompatible-signature" }],
            attemptsUsed: 2,
            budget: ready,
          } satisfies Extract<WorkerResponse, { type: "update_result" }>),
          before.selectedIndex,
        ),
      (error) => error instanceof ProgressiveClientError && error.recoverable,
    );
    assert.equal(client.isFinished(), true);
    assert.strictEqual(client.snapshot(), before);
    assert.ok(isSnapshotConsistent(before));
    assert.equal(
      client.receive({ type: "error", message: "late", recoverable: true })
        .kind,
      "unchanged",
    );

    const recovered = createProgressiveRunClient();
    recovered.receive(firstPayload());
    const valid = firstState(recovered);
    const receipt = recovered.receive({
      type: "error",
      message: "扩展阶段失败",
      recoverable: true,
    });
    assert.equal(receipt.kind, "complete");
    assert.strictEqual(receipt.snapshot?.matrix, valid.matrix);
    assert.strictEqual(receipt.snapshot?.solutions, valid.solutions);
    assert.equal(receipt.snapshot?.selectedIndex, valid.selectedIndex);
    assert.equal(receipt.snapshot?.defaultSelection, valid.defaultSelection);
    assert.equal(firstState(recovered).reason, "error");
    assert.equal(firstState(recovered).error, "扩展阶段失败");
    assert.equal(recovered.hasValidResult(), true);
  });

  it("最终完成状态能补齐漏送的增量，而不是拿空结果替换首解", () => {
    const client = createProgressiveRunClient();
    client.receive(firstPayload());
    const useful = aUsefulChange();
    const before = firstState(client);
    const finalState = mergeProgressiveDelta(
      before,
      [useful.change],
      secondaryId,
    );
    assert.equal(finalState.changed, true);
    const completed = completePayload(finalState);
    const receipt = client.receive(completed, useful.oldIndex);
    assert.equal(receipt.kind, "complete");
    const snapshot = firstState(client);
    const cell = snapshot.matrix[useful.position.row]?.[useful.position.col];
    assert.ok(cell);
    assert.equal(
      cell,
      completed.matrix[useful.position.row]?.[useful.position.col],
    );
    assert.equal(snapshot.solutions.indexOf(cell), snapshot.selectedIndex);
    assert.equal(snapshot.solutions.length, before.solutions.length);
    assert.equal(snapshot.attemptsUsed, 18);
    assert.ok(isSnapshotConsistent(snapshot));
    assert.equal(snapshot.reason, "complete");
    assert.strictEqual(client.receive(completed).snapshot, snapshot);
  });

  it("空首解以 no_solution 正常收尾；首个有效解前的错误仍是 fatal", () => {
    const client = createProgressiveRunClient();
    const empty = buildSudokuDecisionMatrix([]);
    const receipt = client.receive(completePayload(empty, "no_solution"));
    assert.equal(receipt.kind, "complete");
    assert.equal(firstState(client).solutions.length, 0);
    assert.equal(firstState(client).reason, "no_solution");
    assert.equal(client.hasValidResult(), false);

    const failed = createProgressiveRunClient();
    assert.throws(
      () => failed.receive({ type: "error", message: "初始失败" }),
      (error) => error instanceof ProgressiveClientError && !error.recoverable,
    );
    assert.equal(failed.snapshot(), null);
  });

  it("拒绝越过上限的批次预算，保守保留已到达首解", () => {
    const client = createProgressiveRunClient();
    client.receive(firstPayload());
    const before = firstState(client);
    const change = aUsefulChange().change;
    assert.throws(
      () =>
        client.receive(
          structuredClone({
            type: "update_result",
            changes: [change],
            attemptsUsed: 19,
            budget: {
              canContinue: false,
              remainingMs: 8000,
              remainingAttempts: 0,
              reason: "attempt_limit",
            },
          } satisfies Extract<WorkerResponse, { type: "update_result" }>),
          before.selectedIndex,
        ),
      (error) => error instanceof ProgressiveClientError && error.recoverable,
    );
    assert.strictEqual(client.snapshot(), before);
  });

  it("first_result 不提前撤掉整轮计时器，完成或错误才结束它", async () => {
    const client = createProgressiveRunClient();
    let lateCompletion: ReturnType<typeof setTimeout> | undefined;
    let resolveAfterComplete: (value: ProgressiveRunSnapshot | null) => void =
      () => {};
    const run = runWithSolveTimeout<ProgressiveRunSnapshot | null>(
      (resolve) => {
        resolveAfterComplete = resolve;
      },
      {
        timeoutMs: 50,
        onTimeout: () => {
          if (lateCompletion !== undefined) clearTimeout(lateCompletion);
        },
      },
    );
    setTimeout(() => {
      const receipt = client.receive(firstPayload());
      assert.equal(receipt.kind, "first_result");
      assert.equal(client.isFinished(), false);
      assert.equal(run.isSettled(), false);
    }, 0);
    lateCompletion = setTimeout(() => {
      resolveAfterComplete(client.receive(completePayload(base)).snapshot);
    }, 140);
    await assert.rejects(run.promise, SolveTimeoutError);
    assert.equal(client.hasValidResult(), true);
    assert.equal(client.isFinished(), false);
  });
});
