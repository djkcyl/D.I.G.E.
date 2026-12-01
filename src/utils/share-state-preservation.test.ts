/**
 * 草稿与零值分享保真回归。只测协议边界，不冒充浏览器或外部老版本实机验收。
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { CalcParams, ManualBaseLine, OscPoolConfig } from "../types/calc";
import { DEFAULT_PARAMS } from "./defaultParams";
import { buildGridCode } from "./gridCode";
import {
  buildShareUrl,
  decodeShareParams,
  encodeShareParams,
  type ShareParams,
} from "./shareParams";

const DEFAULT_BASELINE_TOKEN = "BYWbxaWqZPouOzPcHcKNWpiDASHQvyPWmBguyJlWTdOuN";
const ORDINARY_BASELINE_TOKEN =
  "RaryzIwDfybNDJgxSvuyVPngPKVetJUydgMxJAvUkxUPtBdyZYqlnowQtvgfNHEaIWEShEoAqLmexwOeevamDONkGeHNnaUhzNPvdmyYwScVCAnhizkOAyYegBPRqIOkXUcYdUykUersDAtoofoqeTjcUIpBjjEPINFjCMXuuvznhqt";
interface CompleteParams extends ShareParams {
  oscPools: OscPoolConfig[];
  manualBaseLines: ManualBaseLine[];
}

function decodeParams(token: string): CalcParams {
  return { ...DEFAULT_PARAMS, ...decodeShareParams(token) } as CalcParams;
}

function pool(
  fuelId = "ore",
  maxPerMin = 0.55,
  deviceLimit = 48,
  enabled = true,
  preferUse = true,
  lockFeedRate = false,
): OscPoolConfig {
  return {
    id: `original-${fuelId}`,
    fuelId,
    enabled,
    deviceLimit,
    maxPerMin,
    preferUse,
    lockFeedRate,
  };
}

function completeParams(): CompleteParams {
  return {
    ...DEFAULT_PARAMS,
    targetPower: 6100,
    maxWaste: 5000,
    factoryRegion: "valley",
    primaryFuelId: "wulingMid",
    secondaryFuelId: "wulingHigh",
    oscPools: [
      pool("ore", 0.55, 80, true, true, false),
      pool("wulingHigh", 0.55, 130, false, true, true),
    ],
    manualBaseLines: [
      { id: "line-original", fuelId: "ore", count: 3 },
      { id: "line-wide", fuelId: "wulingHigh", count: 16 },
    ],
  };
}

function draftParams(): CompleteParams {
  return {
    ...completeParams(),
    oscPools: [
      ...completeParams().oscPools,
      pool("valleyLow", 0, 48, true, true, false),
    ],
    manualBaseLines: [
      ...completeParams().manualBaseLines,
      { id: "line-draft", fuelId: "valleyLow", count: 0 },
    ],
  };
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const child of Object.values(value)) {
      deepFreeze(child);
    }
  }
  return value;
}

function assertAllEncodersReject(params: ShareParams): void {
  assert.equal(encodeShareParams(params), null);
  assert.equal(buildShareUrl(params), null);
  assert.equal(buildGridCode(params), null);
}

test("未表达草稿意图时，默认配置保持基线 token 字符串", () => {
  const params = {
    ...DEFAULT_PARAMS,
    oscPools: DEFAULT_PARAMS.oscPools?.map((slot) => ({ ...slot })),
  };
  assert.equal(encodeShareParams(params), DEFAULT_BASELINE_TOKEN);
});

test("完整正值参数的位串顺序、宽值与锁定规则保持基线", () => {
  const token = encodeShareParams(completeParams());
  assert.equal(token, ORDINARY_BASELINE_TOKEN);
  const restored = decodeParams(token);
  assert.deepEqual(
    restored.oscPools?.map(({ fuelId, maxPerMin, deviceLimit, enabled }) => ({
      fuelId,
      maxPerMin,
      deviceLimit,
      enabled,
    })),
    [
      { fuelId: "ore", maxPerMin: 0.55, deviceLimit: 80, enabled: true },
      {
        fuelId: "wulingHigh",
        maxPerMin: 0.6,
        deviceLimit: 130,
        enabled: false,
      },
    ],
  );
  assert.deepEqual(
    restored.manualBaseLines?.map(({ fuelId, count }) => ({ fuelId, count })),
    [
      { fuelId: "ore", count: 3 },
      { fuelId: "wulingHigh", count: 16 },
    ],
  );
});

test("零投料启用池保留零投料、真实燃料和启用配置", () => {
  const params = completeParams();
  params.oscPools = [pool("ore", 0, 80, true, true, false)];
  const restored = decodeParams(encodeShareParams(params) ?? "");
  const slot = restored.oscPools?.[0];
  assert.ok(slot);
  assert.equal(slot.fuelId, "ore");
  assert.equal(slot.maxPerMin, 0);
  assert.equal(slot.deviceLimit, 80);
  assert.equal(slot.enabled, true);
  assert.equal(slot.preferUse, true);
  assert.equal(slot.lockFeedRate, false);
});

test("零投料但停用的池保留燃料、设备与显式停用状态", () => {
  const params = completeParams();
  params.oscPools = [pool("wulingHigh", 0, 130, false, true, false)];
  const slot = decodeParams(encodeShareParams(params) ?? "").oscPools?.[0];
  assert.ok(slot);
  assert.equal(slot.fuelId, "wulingHigh");
  assert.equal(slot.maxPerMin, 0);
  assert.equal(slot.deviceLimit, 130);
  assert.equal(slot.enabled, false);
  assert.equal(slot.preferUse, true);
  assert.notEqual(slot.fuelId, "ore");
});

test("零台数常驻草稿不会被静默删除", () => {
  const restored = decodeParams(encodeShareParams(draftParams()) ?? "");
  assert.equal(restored.manualBaseLines?.length, 3);
  assert.equal(restored.manualBaseLines?.[2]?.count, 0);
  assert.equal(restored.manualBaseLines?.[2]?.fuelId, "valleyLow");
  assert.equal(restored.manualBaseLines?.[1]?.count, 16);
});

test("显式空数组不会与缺失数组混淆，其他草稿可分别恢复", () => {
  const explicitEmpty = completeParams();
  explicitEmpty.oscPools = [];
  const restored = decodeParams(encodeShareParams(explicitEmpty) ?? "");
  assert.deepEqual(restored.oscPools, []);
  assert.ok(restored.manualBaseLines);
  assert.equal(restored.manualBaseLines?.length, 2);
});

test("只有其他常驻草稿时，不得凭其他草稿制造空 oscPools 数组", () => {
  const params: ShareParams = completeParams();
  delete params.oscPools;
  params.manualBaseLines = [{ id: "line-draft", fuelId: "ore", count: 0 }];
  const restored = decodeShareParams(encodeShareParams(params) ?? "") as Pick<
    CalcParams,
    "oscPools" | "manualBaseLines"
  > | null;
  assert.ok(restored);
  assert.equal(restored.oscPools, undefined);
  assert.equal(restored.manualBaseLines?.[0]?.count, 0);
});

test("四槽与第五项边界保持，第五项不生成额外配置或燃料", () => {
  const params = completeParams();
  params.oscPools = [
    pool("ore", 0.55, 80, true, true, false),
    pool("valleyLow", 0, 48, true, true, false),
    pool("wulingLow", 0.55, 130, false, true, true),
    pool("wulingHigh", 0, 48, false, true, false),
    pool("unknownFuel", 1, 48, true, true, false),
    pool("wulingHigh", 0, 48, false, true, false),
  ];
  const restored = decodeParams(encodeShareParams(params) ?? "");
  assert.equal(restored.oscPools?.length, 4);
  assert.deepEqual(
    restored.oscPools?.map((slot) => [
      slot.fuelId,
      slot.maxPerMin,
      slot.deviceLimit,
      slot.enabled,
    ]),
    [
      ["ore", 0.55, 80, true],
      ["valleyLow", 0, 48, true],
      ["wulingLow", 0.6, 130, false],
      ["wulingHigh", 0, 48, false],
    ],
  );
  assert.equal(
    restored.oscPools?.some((slot) => slot.fuelId === "unknownFuel"),
    false,
  );
});

test("默认空槽与没有配置意图的槽不被转成 ore", () => {
  const params = completeParams();
  params.oscPools = [
    pool("none", 0, 48, false, false, false),
    pool("none", 0, 48, true, false, false),
  ];
  const restored = decodeShareParams(encodeShareParams(params) ?? "");
  const pools = (restored?.oscPools ?? []) as OscPoolConfig[];
  assert.equal(
    pools.some((slot) => slot.fuelId === "ore"),
    false,
  );
});

test("编码和解码不修改输入参数对象与嵌套配置", () => {
  const params = deepFreeze(draftParams());
  const before = structuredClone(params);
  assert.equal(typeof encodeShareParams(params), "string");
  const token = encodeShareParams(params);
  assert.ok(token);
  decodeShareParams(token);
  assert.deepEqual(params, before);
  assert.ok(Object.isFrozen(params.oscPools));
  assert.ok(Object.isFrozen(params.oscPools[0]));
});

test("可同时含有效草稿，未知正值燃料仍须 fail-fast", () => {
  const params = draftParams();
  params.oscPools[1] = pool("unknownFuel", 1, 48, true, true, false);
  assertAllEncodersReject(params);
});

test("可同时含有效草稿，实际消费的额外覆盖丢失仍须 fail-fast", () => {
  const params = draftParams();
  params.manualBaseLines = [
    { id: "ore-covered", fuelId: "ore", count: 2 },
    { id: "ore-draft", fuelId: "valleyLow", count: 0 },
  ];
  params.fuelOverrides = { ore: { power: 123, burnTime: 10 } };
  assertAllEncodersReject(params);
});

test("旧 token 缺失草稿 marker 时，应合法回落且不强制 presence", () => {
  const restored = decodeShareParams(DEFAULT_BASELINE_TOKEN);
  assert.ok(restored);
  assert.equal(restored.primaryFuelId, DEFAULT_PARAMS.primaryFuelId);
  assert.equal(restored.oscPools, undefined);
  assert.equal(Object.hasOwn(restored, "_hasDraftPools"), false);
});
