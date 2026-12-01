import assert from "node:assert/strict";
import test from "node:test";
import type { CalcParams } from "../types/calc";
import { DEFAULT_PARAMS } from "./defaultParams";
import { buildGridCode } from "./gridCode";
import {
  buildShareUrl,
  decodeShareParams,
  encodeShareParams,
  type ShareParams,
} from "./shareParams";

function pool(
  fuelId = "ore",
  maxPerMin = 0.55,
  deviceLimit = 80,
  enabled = true,
) {
  return {
    id: `pool-${fuelId}`,
    fuelId,
    enabled,
    deviceLimit,
    maxPerMin,
  };
}

function baseLine(fuelId = "valleyHigh", count = 1) {
  return { id: `line-${fuelId}`, fuelId, count };
}

function validParams(): ShareParams {
  return {
    ...DEFAULT_PARAMS,
    oscPools: [pool()],
    manualBaseLines: [baseLine()],
    fuelOverrides: {},
  };
}

function decodeParams(token: string): CalcParams {
  return { ...DEFAULT_PARAMS, ...decodeShareParams(token) } as CalcParams;
}

function assertAllEncodersReject(params: ShareParams): void {
  assert.equal(encodeShareParams(params), null);
  assert.equal(buildShareUrl(params), null);
  assert.equal(buildGridCode(params), null);
}

test("正投料池使用未知燃料时，不得生成会被解码为 ore 的码", () => {
  const params = validParams();
  params.oscPools = [pool("unknownFuel")];
  assertAllEncodersReject(params);
});

test("停用但保留正投料的池使用 customSecondary 时，也不得替换成 ore", () => {
  const params = validParams();
  params.oscPools = [pool("customSecondary", 0.55, 80, false)];
  assertAllEncodersReject(params);
});

test("正投料池缺少燃料或显式 none 时，不借缺省燃料造电", () => {
  for (const fuelId of [undefined, "none"]) {
    const params = validParams();
    params.oscPools = [{ ...pool(), fuelId }];
    assertAllEncodersReject(params);
  }
});

test("正台数常驻行引用未知或不支持的燃料时，拒绝完整出码", () => {
  for (const fuelId of ["unknownFuel", "customSecondary"]) {
    const params = validParams();
    params.manualBaseLines = [baseLine(fuelId, 2)];
    assertAllEncodersReject(params);
  }
});

test("仅被有效常驻行消费的额外覆盖丢失时，不能继续出码", () => {
  const params = validParams();
  params.manualBaseLines = [baseLine("ore", 2)];
  params.fuelOverrides = { ore: { power: 123, burnTime: 10 } };
  assertAllEncodersReject(params);
});

test("正投料池消费的覆盖丢失时，启用与停用配置都拒绝", () => {
  for (const enabled of [true, false]) {
    const params = validParams();
    params.oscPools = [pool("ore", 0.55, 80, enabled)];
    params.fuelOverrides = { ore: { power: 123, burnTime: 10 } };
    assertAllEncodersReject(params);
  }
});

test("零投料和零台数草稿不阻断其余有效配置，旧草稿合同仍单独保留", () => {
  const params = validParams();
  params.oscPools = [pool(), pool("unknownFuel", 0)];
  params.manualBaseLines = [baseLine("customSecondary", 0)];
  params.fuelOverrides = { futureFuel: { power: 123 } };

  const token = encodeShareParams(params);
  assert.ok(token);
  assert.equal(decodeParams(token)?.oscPools?.length, 1);
  assert.equal(decodeParams(token)?.manualBaseLines, undefined);
});

test("四条可编码池仍然通过，第五条不篡改本轮校验范围", () => {
  const params = validParams();
  params.oscPools = [
    ...Array.from({ length: 4 }, () => pool("ore", 0.55, 80)),
    pool("unknownFuel", 1, 48),
  ];

  const token = encodeShareParams(params);
  assert.ok(token);
  assert.equal(decodeParams(token)?.oscPools?.length, 4);
});

test("未锁定高精度投料与 80/130 设备原值保持可分享", () => {
  const params = validParams();
  params.oscPools = [pool("ore", 0.55, 80), pool("valleyLow", 0.55, 130)];

  const token = encodeShareParams(params);
  assert.ok(token);
  const restored = decodeParams(token);
  assert.deepEqual(
    restored?.oscPools?.map((slot) => slot.maxPerMin),
    [0.55, 0.55],
  );
  assert.deepEqual(
    restored?.oscPools?.map((slot) => slot.deviceLimit),
    [80, 130],
  );
});

test("仅显式锁定投料使用十分位，旧偏好不升级为锁定", () => {
  const params = validParams();
  const first = (params.oscPools as CalcParams["oscPools"])?.[0];
  assert.ok(first);
  params.oscPools = [{ ...first, lockFeedRate: true, preferUse: true }];

  const token = encodeShareParams(params);
  assert.ok(token);
  const restored = decodeParams(token)?.oscPools?.[0];
  assert.equal(restored?.maxPerMin, 0.6);
  assert.equal(restored?.lockFeedRate, true);
  assert.equal(restored?.preferUse, true);

  const legacy = validParams();
  const legacyPool = (legacy.oscPools as CalcParams["oscPools"])?.[0];
  assert.ok(legacyPool);
  legacy.oscPools = [{ ...legacyPool, preferUse: true }];
  const legacyToken = encodeShareParams(legacy);
  assert.ok(legacyToken);
  const legacyPoolDecoded = decodeParams(legacyToken)?.oscPools?.[0];
  assert.equal(legacyPoolDecoded?.lockFeedRate, false);
  assert.equal(legacyPoolDecoded?.maxPerMin, 0.55);
});

test("主副燃料覆盖继续使用原有字段保真", () => {
  const params = validParams();
  params.primaryFuelId = "customPrimary";
  params.secondaryFuelId = "valleyHigh";
  params.fuelOverrides = {
    customPrimary: { power: 123, burnTime: 10 },
    valleyHigh: { power: 1101, burnTime: 39 },
  };

  const token = encodeShareParams(params);
  assert.ok(token);
  assert.deepEqual(decodeParams(token)?.fuelOverrides, {
    customPrimary: { power: 123, burnTime: 10 },
    valleyHigh: { power: 1101, burnTime: 39 },
  });
});

test("未被引用的覆盖、等值覆盖和缺省基础值不误拦", () => {
  const params = validParams();
  params.fuelOverrides = {
    ore: { power: 50, burnTime: 8 },
    valleyLow: { power: 220 },
    unusedFuel: { power: 999, burnTime: 99 },
  };

  const token = encodeShareParams(params);
  assert.ok(token);
  assert.equal(decodeParams(token)?.oscPools?.[0]?.fuelId, "ore");
});

test("空覆盖表、缺省池与常驻行不改变原通用编码路径", () => {
  const params: ShareParams = {
    ...DEFAULT_PARAMS,
    oscPools: [],
    manualBaseLines: [],
  };
  const token = encodeShareParams(params);
  assert.ok(token);
  const restored = decodeParams(token);
  assert.equal(restored?.targetPower, DEFAULT_PARAMS.targetPower);
  assert.equal(restored?.primaryFuelId, DEFAULT_PARAMS.primaryFuelId);
  assert.equal(restored?.secondaryFuelId, DEFAULT_PARAMS.secondaryFuelId);
});

test("保真校验不修改有效或无效源参数", () => {
  const valid = validParams();
  const validBefore = structuredClone(valid);
  assert.ok(encodeShareParams(valid));
  assert.deepEqual(valid, validBefore);

  const invalid = validParams();
  invalid.oscPools = [pool("customSecondary")];
  const invalidBefore = structuredClone(invalid);
  assertAllEncodersReject(invalid);
  assert.deepEqual(invalid, invalidBefore);
});

test("非法投料及设备输入继续走原有拒绝路径", () => {
  for (const invalid of [
    { maxPerMin: -0.1, deviceLimit: 48 },
    { maxPerMin: Number.NaN, deviceLimit: 48 },
    { maxPerMin: 0.5, deviceLimit: 0 },
    { maxPerMin: 0.5, deviceLimit: 1.5 },
  ]) {
    const params = validParams();
    params.oscPools = [{ ...pool(), ...invalid }];
    assertAllEncodersReject(params);
  }
});
