import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_PARAMS } from "./defaultParams";
import { FactoryDesigner } from "./FactoryDesigner";
import { normalizeProfileParams } from "./profileParams";
import {
  getActiveProfile,
  loadProfilesStorage,
  PROFILES_STORAGE_KEY,
  saveProfilesStorage,
} from "./profileStorage";

function installLocalStorage(initial: string | null) {
  let value = initial;
  const writes: Array<{ key: string; value: string }> = [];
  Object.assign(globalThis, {
    window: {
      localStorage: {
        getItem: (key: string) => (key === PROFILES_STORAGE_KEY ? value : null),
        setItem: (key: string, next: string) => {
          value = next;
          writes.push({ key, value: next });
        },
      },
    },
  });
  return {
    writes,
    value: () => value,
  };
}

function storedState(params: unknown) {
  return {
    version: 1,
    activeProfileId: "profile-a",
    profiles: [
      {
        id: "profile-a",
        name: "正常存档",
        createdAt: 1,
        updatedAt: 2,
        params,
      },
    ],
  };
}

test("现行合法存档保留嵌套配置、未知字段和宽设备原值", () => {
  const result = normalizeProfileParams({
    ...DEFAULT_PARAMS,
    targetPower: 6000,
    maxWaste: 5000,
    futureSwitch: { enabled: true },
    oscPools: [
      {
        id: "pool-a",
        fuelId: "customPrimary",
        deviceLimit: 80,
        maxPerMin: 0.55,
        lockFeedRate: false,
        preferUse: true,
        futurePoolField: "keep-pool",
      },
      {
        id: "pool-b",
        fuelId: "valleyHigh",
        deviceLimit: 130,
        targetWatt: 220,
      },
    ],
    manualBaseLines: [
      {
        id: "line-a",
        fuelId: "wulingHigh",
        count: 130,
        futureLineField: "keep-line",
      },
    ],
    fuelOverrides: {
      customPrimary: {
        power: 220,
        burnTime: 40,
        futureOverrideField: "keep-override",
      },
    },
  });

  assert.deepEqual(result.futureSwitch, { enabled: true });
  assert.equal(result.maxWaste, 5000);
  assert.deepEqual(
    result.oscPools?.map((pool) => pool.deviceLimit),
    [80, 130],
  );
  assert.equal(result.oscPools?.[0]?.maxPerMin, 0.55);
  assert.equal(result.oscPools?.[0]?.lockFeedRate, false);
  assert.equal(result.oscPools?.[0]?.preferUse, true);
  assert.equal(result.oscPools?.[1]?.targetWatt, 220);
  assert.equal(result.manualBaseLines?.[0]?.count, 130);
  assert.equal(result.fuelOverrides?.customPrimary?.power, 220);
  assert.equal(result.fuelOverrides?.customPrimary?.burnTime, 40);
  assert.equal(
    (result.oscPools?.[0] as { futurePoolField?: unknown })?.futurePoolField,
    "keep-pool",
  );
  assert.equal(
    (result.manualBaseLines?.[0] as { futureLineField?: unknown })
      ?.futureLineField,
    "keep-line",
  );
});

test("缺省配置套用默认值且各存档不共享池数组或池对象", () => {
  const first = normalizeProfileParams(undefined);
  const second = normalizeProfileParams({});

  assert.deepEqual(first, DEFAULT_PARAMS);
  assert.notEqual(first.oscPools, DEFAULT_PARAMS.oscPools);
  assert.notEqual(first.oscPools, second.oscPools);
  assert.notEqual(first.oscPools?.[0], second.oscPools?.[0]);

  const firstPool = first.oscPools?.[0];
  assert.ok(firstPool);
  firstPool.fuelId = "ore";
  assert.equal(second.oscPools?.[0]?.fuelId, "none");
  assert.equal(DEFAULT_PARAMS.oscPools?.[0]?.fuelId, "none");
});

test("旧数字字符串恢复为数值并保留合法宽冗余值", () => {
  const result = normalizeProfileParams({
    targetPower: "6000",
    minBatteryPercent: "5",
    maxWaste: "5000",
    maxBranches: "99",
    phaseOffsetBranch1: "17",
    phaseOffsetBranch2: "-1",
    oscPools: [],
  });

  assert.equal(result.targetPower, 6000);
  assert.equal(result.minBatteryPercent, 5);
  assert.equal(result.maxWaste, 5000);
  assert.equal(result.maxBranches, 99);
  assert.equal(result.phaseOffsetBranch1, 17);
  assert.equal(result.phaseOffsetBranch2, -1);
  assert.equal(
    normalizeProfileParams({ targetPower: "bad" }).targetPower,
    5800,
  );
});

test("原复现的坏池容器不再进入求解器造成 entries 异常", () => {
  const result = normalizeProfileParams({
    targetPower: "6000",
    oscPools: {},
    manualBaseLines: {},
  });

  assert.equal(result.targetPower, 6000);
  assert.equal(result.oscPools?.[0]?.fuelId, "none");
  assert.equal(result.manualBaseLines, undefined);
  assert.doesNotThrow(() => new FactoryDesigner(result));
});

test("显式空数组及仅含坏项的数组不会被误认为存在有效池", () => {
  assert.deepEqual(normalizeProfileParams({ oscPools: [] }).oscPools, []);
  assert.deepEqual(
    normalizeProfileParams({ oscPools: [null, "bad", 1, []] }).oscPools,
    [],
  );
});

test("池混合数据保留可恢复项、去重标识且不升级旧偏好", () => {
  const result = normalizeProfileParams({
    oscPools: [
      {
        id: "pool-a",
        fuelId: "customPrimary",
        deviceLimit: 80,
        maxPerMin: 0.55,
        lockFeedRate: true,
        preferUse: true,
      },
      {
        id: "pool-a",
        fuelId: "futureFuel",
        deviceLimit: 130,
        maxPerMin: 0.55,
        preferUse: true,
        lockFeedRate: "true",
        enabled: "false",
      },
      { fuelId: "none", maxPerMin: "bad", targetWatt: "220" },
      null,
    ],
  });

  assert.equal(result.oscPools?.length, 3);
  assert.equal(result.oscPools?.[0]?.maxPerMin, 0.6);
  assert.equal(result.oscPools?.[0]?.lockFeedRate, true);
  assert.equal(result.oscPools?.[0]?.deviceLimit, 80);
  assert.equal(result.oscPools?.[1]?.maxPerMin, 0.55);
  assert.equal(result.oscPools?.[1]?.lockFeedRate, undefined);
  assert.equal(result.oscPools?.[1]?.enabled, undefined);
  assert.equal(result.oscPools?.[1]?.fuelId, "futureFuel");
  assert.equal(result.oscPools?.[1]?.deviceLimit, 130);
  assert.notEqual(result.oscPools?.[0]?.id, result.oscPools?.[1]?.id);
  assert.equal("maxPerMin" in (result.oscPools?.[2] ?? {}), false);
  assert.equal(result.oscPools?.[2]?.targetWatt, 220);
});

test("未锁定的原投料保留精度，错类型锁定不是显式授权", () => {
  for (const lockFeedRate of [false, undefined, "true"]) {
    const result = normalizeProfileParams({
      oscPools: [
        {
          id: "pool-a",
          fuelId: "valleyLow",
          deviceLimit: 48,
          maxPerMin: 0.55,
          lockFeedRate,
          preferUse: true,
        },
      ],
    });
    assert.equal(result.oscPools?.[0]?.maxPerMin, 0.55);
    assert.notEqual(result.oscPools?.[0]?.lockFeedRate, true);
    assert.equal(result.oscPools?.[0]?.preferUse, true);
  }
});

test("常驻行保留零台数草稿及现有有限数值，仅剔除不可判定行", () => {
  const result = normalizeProfileParams({
    manualBaseLines: [
      { id: "line-a", fuelId: "wulingHigh", count: "130" },
      { id: "line-a", fuelId: "ore", count: 3 },
      { fuelId: "valleyLow", count: 0 },
      { fuelId: "valleyLow", count: 1.5 },
      { fuelId: "valleyLow", count: "bad" },
      null,
      "bad",
    ],
  });

  assert.equal(result.manualBaseLines?.length, 4);
  assert.deepEqual(
    result.manualBaseLines?.map((line) => line.count),
    [130, 3, 0, 1.5],
  );
  assert.notEqual(
    result.manualBaseLines?.[0]?.id,
    result.manualBaseLines?.[1]?.id,
  );
});

test("存储保留设备零负值，求解仍执行原设备预算回退", () => {
  const result = normalizeProfileParams({
    oscPools: [
      {
        id: "pool-zero",
        fuelId: "valleyLow",
        maxPerMin: 0.5,
        deviceLimit: 0,
      },
      {
        id: "pool-negative",
        fuelId: "valleyLow",
        maxPerMin: 0.5,
        deviceLimit: -5,
      },
    ],
  });

  assert.deepEqual(
    result.oscPools?.map((pool) => pool.deviceLimit),
    [0, -5],
  );
  const designer = new FactoryDesigner(result);
  assert.deepEqual(
    designer.poolFeedSplit.map((pool) => pool.deviceLimit),
    [48, 48],
  );
});

test("部分燃料覆盖保留基础燃料兜底，未知燃料 ID 不被偷换", () => {
  const result = normalizeProfileParams({
    primaryFuelId: "retiredFuel",
    fuelOverrides: {
      customPrimary: {
        power: "220",
        burnTime: "bad",
        futureMetadata: "keep",
      },
      customSecondary: { power: -1, burnTime: "40" },
      broken: "bad",
    },
  });

  assert.equal(result.primaryFuelId, "retiredFuel");
  assert.equal(result.fuelOverrides?.customPrimary?.power, 220);
  assert.equal(result.fuelOverrides?.customPrimary?.burnTime, undefined);
  assert.equal(result.fuelOverrides?.customSecondary?.power, -1);
  assert.equal(result.fuelOverrides?.customSecondary?.burnTime, 40);
  assert.equal("broken" in (result.fuelOverrides ?? {}), false);
});

test("布尔与枚举按既有规则从严恢复，拒绝隐式字符串真值", () => {
  const result = normalizeProfileParams({
    excludeBelt: "false",
    excludeItemGateLimiter: 1,
    autoPlanBasePools: "false",
    factoryRegion: "futureRegion",
    multiFuelMode: "futureMode",
    inputSourceId: "legacySource",
    inputRateLimitPerMin: 7,
  });

  assert.equal(result.excludeBelt, DEFAULT_PARAMS.excludeBelt);
  assert.equal(
    result.excludeItemGateLimiter,
    DEFAULT_PARAMS.excludeItemGateLimiter,
  );
  assert.equal(result.autoPlanBasePools, DEFAULT_PARAMS.autoPlanBasePools);
  assert.equal(result.factoryRegion, "free");
  assert.equal(result.multiFuelMode, "auto");
  assert.equal(result.inputSourceId, "legacySource");
  assert.equal(result.inputRateLimitPerMin, undefined);
});

test("归一化幂等：条目 ID、池投料和未知字段二次读取不漂移", () => {
  const source = {
    ...DEFAULT_PARAMS,
    futureKey: "keep",
    oscPools: [
      { fuelId: "valleyLow", maxPerMin: 0.55, lockFeedRate: true },
      { fuelId: "valleyHigh", preferUse: true },
    ],
    manualBaseLines: [{ fuelId: "ore", count: 2 }],
  };
  const first = normalizeProfileParams(source);
  const second = normalizeProfileParams(first);

  assert.deepEqual(second, first);
  assert.notEqual(first.oscPools, second.oscPools);
  assert.notEqual(first.manualBaseLines, second.manualBaseLines);
});

test("现行本地存档读取不无故重写且活动档保持", (context) => {
  context.after(() => Reflect.deleteProperty(globalThis, "window"));
  const storage = installLocalStorage(
    JSON.stringify(
      storedState({ targetPower: "6000", deviceMarker: "keep", oscPools: [] }),
    ),
  );

  const state = loadProfilesStorage();
  const active = getActiveProfile(state);
  assert.equal(state.activeProfileId, "profile-a");
  assert.equal(active?.params.targetPower, 6000);
  assert.equal(active?.params.deviceMarker, "keep");
  assert.deepEqual(active?.params.oscPools, []);
  assert.equal(storage.writes.length, 0);
});

test("根、单档及嵌套未知键经保存重读不漂移或降级", (context) => {
  context.after(() => Reflect.deleteProperty(globalThis, "window"));
  const fixture = storedState({
    targetPower: 6000,
    futureParam: { mode: "future" },
    oscPools: [
      {
        id: "pool-draft",
        fuelId: "valleyLow",
        deviceLimit: 80,
        maxPerMin: 0,
        futurePoolField: "keep",
      },
    ],
    manualBaseLines: [
      {
        id: "line-draft",
        fuelId: "ore",
        count: 0,
        futureLineField: "keep",
      },
    ],
    fuelOverrides: {
      customPrimary: { power: 220, futureOverrideField: "keep" },
    },
  });
  const storage = installLocalStorage(
    JSON.stringify({
      ...fixture,
      version: 2,
      futureRoot: { owner: "future" },
      profiles: fixture.profiles.map((profile) => ({
        ...profile,
        futureProfileField: "keep",
      })),
    }),
  );

  const loaded = loadProfilesStorage();
  saveProfilesStorage(loaded);
  const reloaded = loadProfilesStorage();

  assert.deepEqual(reloaded, loaded);
  assert.equal(storage.writes.length, 1);
  assert.equal(reloaded.version, 2);
  assert.deepEqual(reloaded.futureRoot, { owner: "future" });
  assert.equal(reloaded.profiles[0]?.futureProfileField, "keep");
  assert.deepEqual(reloaded.profiles[0]?.params.futureParam, {
    mode: "future",
  });
  assert.equal(reloaded.profiles[0]?.params.oscPools?.[0]?.maxPerMin, 0);
  assert.equal(reloaded.profiles[0]?.params.manualBaseLines?.[0]?.count, 0);
  assert.equal(reloaded.profiles[0]?.params.oscPools?.[0]?.deviceLimit, 80);
  assert.equal(
    (
      reloaded.profiles[0]?.params.fuelOverrides?.customPrimary as
        | { futureOverrideField?: unknown }
        | undefined
    )?.futureOverrideField,
    "keep",
  );
});

test("旧预设名迁移仍写回；保存时归一化嵌套结构", (context) => {
  context.after(() => Reflect.deleteProperty(globalThis, "window"));
  const fixture = storedState({ targetPower: "7300", oscPools: {} });
  fixture.profiles[0].name = " 武陵 - 7300W ";
  const storage = installLocalStorage(JSON.stringify(fixture));

  const state = loadProfilesStorage();
  assert.equal(state.profiles[0]?.name, "武陵");
  assert.equal(storage.writes.length, 1);

  saveProfilesStorage(state);
  assert.equal(storage.writes.length, 2);
  const persisted = JSON.parse(storage.value() ?? "{}") as {
    version?: number;
    activeProfileId?: string;
    profiles?: Array<{
      params?: { targetPower?: unknown; oscPools?: unknown };
    }>;
  };
  assert.equal(persisted.version, 1);
  assert.equal(persisted.activeProfileId, "profile-a");
  assert.equal(persisted.profiles?.[0]?.params?.targetPower, 7300);
  assert.ok(Array.isArray(persisted.profiles?.[0]?.params?.oscPools));
});
