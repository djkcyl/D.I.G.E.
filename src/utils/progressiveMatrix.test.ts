import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MessageChannel } from "node:worker_threads";
import type { CalcParams, SolutionResult } from "../types/calc";
import type { BranchRowIndex } from "../types/matrix";
import { getWasteColumnIndex } from "../types/matrix";
import { buildCandidateSignature } from "./candidateSignature";
import {
  buildSudokuDecisionMatrix,
  compareSolutions,
  findSelectionForSolution,
} from "./decisionMatrix";
import { DEFAULT_PARAMS } from "./defaultParams";
import { FactoryDesigner } from "./FactoryDesigner";
import {
  mergeProgressiveDelta,
  type ProgressiveDecisionSnapshot,
  type ProgressiveMatrixChange,
} from "./progressiveMatrix";

/** 消息中每个候选的所属坐标和统一签名均直接来自其真实字段。 */
function changeOf(solution: SolutionResult): ProgressiveMatrixChange {
  return {
    row: (Math.max(1, solution.branchCount) - 1) as BranchRowIndex,
    col: getWasteColumnIndex(solution.waste),
    signature: buildCandidateSignature(solution),
    solution,
  };
}

function sameSlot(a: SolutionResult, b: { row: number; col: number }): boolean {
  return (
    Math.max(1, a.branchCount) - 1 === b.row &&
    getWasteColumnIndex(a.waste) === b.col
  );
}

interface Packet {
  state: ProgressiveDecisionSnapshot;
  changes: ProgressiveMatrixChange[];
  secondaryId?: string | null;
}

describe("有界渐进式矩阵合并", () => {
  const params: CalcParams = {
    ...structuredClone(DEFAULT_PARAMS),
    targetPower: 7665,
    factoryRegion: "wuling",
    primaryFuelId: "wulingMid",
    autoPlanBasePools: true,
  };
  const designer = new FactoryDesigner(params);
  const candidates = designer.solveCandidates();
  const secondaryId = designer.secondaryFuel?.id;
  // 明确首解是阶段性片段，避免要求“完整初始集合”还凭空包含一个更优候选。
  const initialSubset = candidates.slice(0, Math.ceil(candidates.length / 2));
  const source = buildSudokuDecisionMatrix(initialSubset, secondaryId);
  const initial: ProgressiveDecisionSnapshot = {
    ...source,
    selectedIndex: source.solutions.length - 1,
  };
  assert.equal(candidates.length, 1274);
  assert.ok(candidates[0]);
  const proposed = changeOf(candidates[0]);

  it("同一格可更新，但用户保持原坐标，矩阵和数组引用一致", () => {
    const pair = initial.solutions
      .flatMap((selected, selectedIndex) => {
        const position = findSelectionForSolution(initial.matrix, selected);
        if (!position || (position.row === 0 && position.col === 2)) return [];
        const better = candidates.find(
          (candidate) =>
            sameSlot(candidate, position) &&
            candidate !== selected &&
            buildCandidateSignature(candidate) !==
              buildCandidateSignature(selected) &&
            compareSolutions(candidate, selected, secondaryId) < 0,
        );
        return better ? [{ selectedIndex, position, better }] : [];
      })
      .find(() => true);
    assert.ok(pair, "真实候选集应包含同格但可优选的变体");
    const current = { ...initial, selectedIndex: pair.selectedIndex };

    const snapshot = structuredClone(current);
    const result = mergeProgressiveDelta(
      current,
      [changeOf(pair.better)],
      secondaryId,
    );
    assert.equal(result.changed, true);
    assert.equal(
      result.matrix[pair.position.row]?.[pair.position.col],
      pair.better,
    );
    assert.equal(
      result.solutions[result.selectedIndex],
      pair.better,
      "重排时仍指向用户原来格的当前候选",
    );
    assert.equal(result.defaultSelection, initial.defaultSelection);
    assert.deepEqual(current, snapshot, "合并不得修改首解快照");
    for (const row of result.matrix) {
      for (const cell of row) {
        if (cell) assert.ok(result.solutions.includes(cell));
      }
    }
  });

  it("重复签名幂等，结构化消息只保证同批引用一致", async () => {
    const selected = initial.solutions[initial.selectedIndex];
    assert.ok(selected);
    const position = findSelectionForSolution(initial.matrix, selected);
    assert.ok(position);
    const extra = candidates.find(
      (candidate) =>
        buildCandidateSignature(candidate) !==
        buildCandidateSignature(selected),
    );
    assert.ok(extra);
    const change = changeOf(extra);

    const first = mergeProgressiveDelta(initial, [change], secondaryId);
    const copied = changeOf(structuredClone(extra));
    const second = mergeProgressiveDelta(first, [copied], secondaryId);
    assert.equal(second.changed, false);
    assert.equal(second.reason, "no_effective_change");
    assert.equal(second.matrix, first.matrix);
    assert.equal(second.solutions, first.solutions);
    assert.equal(second.selectedIndex, first.selectedIndex);

    const { port1, port2 } = new MessageChannel();
    const packet = await new Promise<Packet>((resolve, reject) => {
      port1.on("message", (value: Packet) => {
        port1.close();
        port2.close();
        resolve(value);
      });
      port1.on("messageerror", reject);
      port2.postMessage({
        state: initial,
        changes: [change],
        secondaryId,
      } satisfies Packet);
    });
    const decodedSelected = packet.state.solutions[packet.state.selectedIndex];
    assert.ok(decodedSelected);
    assert.ok(
      packet.state.matrix.flat().includes(decodedSelected),
      "同一批传输内矩阵和数组必须能共享对象",
    );
    assert.notEqual(
      decodedSelected,
      initial.solutions[initial.selectedIndex],
      "另一批不能直接拿源对象的指针比较",
    );

    const mergedFromMessage = mergeProgressiveDelta(
      packet.state,
      packet.changes,
      packet.secondaryId,
    );
    if (mergedFromMessage.changed) {
      for (const row of mergedFromMessage.matrix) {
        for (const cell of row) {
          if (cell) assert.ok(mergedFromMessage.solutions.includes(cell));
        }
      }
    }
  });

  it("无效格、错误签名、极大增量不破坏已到达的首解", () => {
    const cases = [
      {
        change: { ...proposed, row: 3 as BranchRowIndex },
        reason: "invalid_slot",
      },
      { change: { ...proposed, row: 2, col: 2 }, reason: "invalid_slot" },
      {
        change: { ...proposed, signature: "not-the-real-signature" },
        reason: "invalid_signature",
      },
    ] as const;
    const original = structuredClone(initial);
    for (const { change, reason } of cases) {
      const result = mergeProgressiveDelta(initial, [change], secondaryId);
      assert.equal(result.changed, false);
      assert.equal(result.reason, reason);
      assert.equal(result.matrix, initial.matrix);
      assert.equal(result.solutions, initial.solutions);
      assert.deepEqual(initial, original);
    }
    const tooMany = mergeProgressiveDelta(
      initial,
      Array.from({ length: 9 }, () => proposed),
      secondaryId,
    );
    assert.equal(tooMany.changed, false);
    assert.equal(tooMany.reason, "delta_too_large");
    assert.deepEqual(initial, original);
  });

  it("保留纯常驻右上特权和右下废格，不能靠新候选绕过原规则", () => {
    const pureBase = candidates.find(
      (candidate) =>
        candidate.branchCount === 0 || !candidate.oscillating?.length,
    );
    assert.ok(pureBase);
    assert.equal(getWasteColumnIndex(pureBase.waste), 2);
    const baseState: ProgressiveDecisionSnapshot = {
      ...buildSudokuDecisionMatrix([pureBase], secondaryId),
      selectedIndex: 0,
    };
    const alternate = candidates.find(
      (candidate) =>
        candidate.branchCount > 0 &&
        getWasteColumnIndex(candidate.waste) === 2 &&
        compareSolutions(candidate, pureBase, secondaryId) < 0,
    );
    assert.ok(alternate);

    const result = mergeProgressiveDelta(
      baseState,
      [changeOf(alternate)],
      secondaryId,
    );
    assert.equal(result.matrix[0]?.[2], pureBase);
    const deadCorner = mergeProgressiveDelta(
      baseState,
      [{ ...changeOf(alternate), row: 2, col: 2 }],
      secondaryId,
    );
    assert.equal(deadCorner.changed, false);
    assert.equal(deadCorner.matrix[2]?.[2], null);
  });

  it("失效选择或快照引用断开时，不静默跳到别的格", () => {
    const badIndex = mergeProgressiveDelta(
      { ...initial, selectedIndex: initial.solutions.length + 5 },
      [proposed],
      secondaryId,
    );
    assert.equal(badIndex.changed, false);
    assert.equal(badIndex.reason, "selection_unavailable");

    const badMatrix = structuredClone(initial.matrix);
    assert.ok(badMatrix[0]?.[0]);
    const badState: ProgressiveDecisionSnapshot = {
      ...initial,
      matrix: badMatrix,
    };
    const invalid = mergeProgressiveDelta(badState, [proposed], secondaryId);
    assert.equal(invalid.changed, false);
    assert.equal(invalid.reason, "invalid_snapshot");
    assert.equal(invalid.matrix, badState.matrix);
  });
});
