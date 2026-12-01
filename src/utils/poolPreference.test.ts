import assert from "node:assert/strict";
import test from "node:test";
import type { CalcParams, SolutionResult } from "../types/calc";
import { DEFAULT_PARAMS } from "./defaultParams";
import { FactoryDesigner } from "./FactoryDesigner";
import {
  poolDownMinTenths,
  poolUpMaxTenths,
  solveWithPoolAdjustChain,
} from "./poolAdjustChain";
import { filterByPoolBattery } from "./poolBatteryPrecheck";
import {
  choosePreferredSolution,
  describePoolPreference,
} from "./poolPreference";
import { planProgressiveVariants } from "./progressiveSearchPlan";
import { decodeShareParams, encodeShareParams } from "./shareParams";

function request(locked = false, rate = 0.5): CalcParams {
  return {
    ...DEFAULT_PARAMS,
    targetPower: 5965,
    factoryRegion: "valley",
    primaryFuelId: "valleyHigh",
    secondaryFuelId: "none",
    oscPools: [
      {
        id: "pool_1",
        enabled: true,
        fuelId: "wulingHigh",
        deviceLimit: 48,
        maxPerMin: rate,
        lockFeedRate: locked,
      },
    ],
  };
}

function solve(params: CalcParams) {
  return solveWithPoolAdjustChain(params, {
    solve: (p) => {
      const designer = new FactoryDesigner(p);
      return {
        candidates: designer.solveCandidates(),
        secondaryId: designer.secondaryFuel?.id,
      };
    },
    precheck: filterByPoolBattery,
  });
}

function poolVariant(base: SolutionResult, params: CalcParams): SolutionResult {
  // 仅替换纯意图输入，检验描述和匹配边界，不冒充新的工厂仿真结果。
  const actual = {
    ...params,
    oscPools: params.oscPools?.map((pool) => ({ ...pool })),
  };
  return { ...base, effectiveParams: actual };
}

test("有效自定义池默认参与保留意图，不再需要旧偏好开关", () => {
  const base = solve(request()).result;
  assert.ok(base.solutions.length > 0);
  const chosen = choosePreferredSolution(request(), base.solutions);
  assert.ok(chosen);
  assert.equal(chosen.effectiveParams?.oscPools?.[0]?.fuelId, "wulingHigh");
  assert.equal(describePoolPreference(request(), chosen)?.kind, "preferred");
});

test("投料相等为绿色；提高为黄色；降投料为绿色", () => {
  const base = solve(request()).result.solutions[0];
  assert.ok(base);
  const original = describePoolPreference(request(), base);
  assert.equal(original?.kind, "preferred");
  assert.equal(original?.actualRate, 0.5);

  const higher = poolVariant(base, request(false, 1.3));
  const increased = describePoolPreference(request(), higher);
  assert.equal(increased?.kind, "costly");
  assert.equal(increased?.changedFeed, true);

  const lower = poolVariant(base, request(false, 0.3));
  const decreased = describePoolPreference(request(), lower);
  assert.equal(decreased?.kind, "preferred");
  assert.equal(decreased?.changedFeed, true);
});

test("停止或未保留指定池时显示红色，不伪造实际投料", () => {
  const base = solve(request()).result.solutions[0];
  assert.ok(base);
  const off = request();
  off.oscPools = off.oscPools?.map((pool) => ({
    ...pool,
    enabled: false,
    maxPerMin: 0,
  }));
  const feedback = describePoolPreference(request(), poolVariant(base, off));
  assert.equal(feedback?.kind, "no_match");
  assert.equal(feedback?.actualRate, undefined);
  assert.equal(feedback?.poolAverageW, undefined);
});

test("锁定只能匹配原投料，不能用更高档解冒充锁定成功", () => {
  const base = solve(request(true)).result;
  const accepted = choosePreferredSolution(request(true), base.solutions);
  assert.ok(accepted);
  const feedback = describePoolPreference(request(true), accepted);
  assert.equal(feedback?.kind, "preferred");
  assert.equal(feedback?.locked, true);
  assert.equal(feedback?.changedFeed, false);

  const variant = poolVariant(base.solutions[0], request(false, 1.3));
  assert.equal(choosePreferredSolution(request(true), [variant]), undefined);
  assert.equal(
    describePoolPreference(request(true), variant)?.kind,
    "no_match",
  );
});

test("锁定的有限计划只保留原投料档位，不新增维度或独立预算", () => {
  const params = request(true);
  const chain = solve(params);
  assert.equal(poolUpMaxTenths(params, 0), 5);
  assert.equal(poolDownMinTenths(params, 0), 5);

  for (const variant of planProgressiveVariants(params, chain)) {
    const pool = variant.params.oscPools?.[0];
    assert.ok(pool);
    assert.equal(pool.maxPerMin, 0.5);
    assert.notEqual(pool.enabled, false);
    assert.ok(variant.tenths === 5 || variant.kind === "wasteRelax");
  }
});

test("多个启用池需要全部匹配；只匹配其中任一并不能变成优先结论", () => {
  const params = request();
  const original = params.oscPools?.[0];
  assert.ok(original);
  const both: CalcParams = {
    ...params,
    oscPools: [
      original,
      {
        id: "pool_2",
        fuelId: "valleyHigh",
        enabled: true,
        deviceLimit: 48,
        maxPerMin: 0.5,
      },
    ],
  };
  const base = solve(params).result.solutions[0];
  const bothPresent = poolVariant(base, both);
  assert.equal(choosePreferredSolution(both, [base, bothPresent]), bothPresent);
  assert.equal(choosePreferredSolution(both, [base]), undefined);
});

test("锁定在分享中只保留自身语义，旧偏好不自动变成锁定", () => {
  const locked = request(true, 0.55);
  const token = encodeShareParams(locked);
  assert.ok(token);
  const decoded = {
    ...DEFAULT_PARAMS,
    ...decodeShareParams(token),
  } as CalcParams;
  assert.equal(decoded.oscPools?.[0]?.lockFeedRate, true);
  assert.equal(decoded.oscPools?.[0]?.maxPerMin, 0.6);

  const legacy = request(true);
  legacy.oscPools = legacy.oscPools?.map((pool) => ({
    ...pool,
    preferUse: true,
    lockFeedRate: false,
  }));
  const legacyToken = encodeShareParams(legacy);
  assert.ok(legacyToken);
  const restored = {
    ...DEFAULT_PARAMS,
    ...decodeShareParams(legacyToken),
  } as CalcParams;
  assert.equal(restored.oscPools?.[0]?.preferUse, true);
  assert.equal(restored.oscPools?.[0]?.lockFeedRate, false);
});

test("分享保留合法设备上限；仅锁定投料时使用十分位档位", () => {
  for (const deviceLimit of [80, 130]) {
    const params = request(true, 0.55);
    const pool = params.oscPools?.[0];
    assert.ok(pool);
    params.oscPools = [{ ...pool, deviceLimit, preferUse: true }];

    const token = encodeShareParams(params);
    assert.ok(token);
    const decoded = {
      ...DEFAULT_PARAMS,
      ...decodeShareParams(token),
    } as CalcParams;
    const restored = decoded.oscPools?.[0];
    assert.equal(restored?.deviceLimit, deviceLimit);
    assert.equal(restored?.maxPerMin, 0.6);
    assert.equal(restored?.preferUse, true);
    assert.equal(restored?.lockFeedRate, true);
  }

  const unlockedToken = encodeShareParams(request(false, 0.55));
  assert.ok(unlockedToken);
  assert.equal(
    (
      {
        ...DEFAULT_PARAMS,
        ...decodeShareParams(unlockedToken),
      } as CalcParams
    ).oscPools?.[0]?.maxPerMin,
    0.55,
  );
});

test("分享拒绝无效投料与设备上限，不归零后静默丢池", () => {
  for (const rate of [Number.NaN, Number.POSITIVE_INFINITY, -0.5]) {
    const params = request();
    const pool = params.oscPools?.[0];
    assert.ok(pool);
    params.oscPools = [{ ...pool, maxPerMin: rate }];
    assert.equal(encodeShareParams(params), null);
  }

  for (const deviceLimit of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    0,
    -1,
    1.5,
  ]) {
    const params = request();
    const pool = params.oscPools?.[0];
    assert.ok(pool);
    params.oscPools = [{ ...pool, deviceLimit }];
    assert.equal(encodeShareParams(params), null);
  }
});
