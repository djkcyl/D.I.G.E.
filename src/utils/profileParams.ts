/**
 * 存档 / 导入参数归一化：保留可识别的旧配置与未知字段，
 * 在进入应用前修复嵌套结构，不改变求解或分享协议语义。
 */
import type { CalcParams, ManualBaseLine, OscPoolConfig } from "../types/calc";
import { PARAM_LIMITS } from "./constants";
import { DEFAULT_PARAMS } from "./defaultParams";
import { DEFAULT_DEVICE_LIMIT } from "./oscBudget";
import { toFeedTenths } from "./poolFeedSplit";
import { normalizeFactoryRegion } from "./regionLimiter";

type RawRecord = Record<string, unknown>;

const MULTI_FUEL_MODES = new Set([
  "auto",
  "legacy",
  "mixed",
  "primaryOnly",
  "secondaryOnly",
]);
const INPUT_RATE_STEPS = new Set([0, 6, 12, 18, 24, 30]);

function isRecord(value: unknown): value is RawRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const result = value.trim();
  return result.length > 0 ? result : undefined;
}

function strictBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function storedId(
  value: unknown,
  prefix: string,
  index: number,
  usedIds: Set<string>,
): string {
  const base = nonEmptyString(value) ?? `${prefix}_${index + 1}`;
  let candidate = base;
  let suffix = 1;
  while (usedIds.has(candidate)) {
    candidate = `${base}_${index + 1}_${suffix}`;
    suffix += 1;
  }
  usedIds.add(candidate);
  return candidate;
}

function normalizeOptionalNumber(
  raw: RawRecord,
  target: RawRecord,
  key: string,
): void {
  const value = finiteNumber(raw[key]);
  if (value === undefined) {
    delete target[key];
  } else {
    target[key] = value;
  }
}

function normalizePool(
  raw: unknown,
  index: number,
  usedIds: Set<string>,
): OscPoolConfig | null {
  if (!isRecord(raw)) return null;
  const result: RawRecord = {
    ...raw,
    id: storedId(raw.id, "pool", index, usedIds),
    fuelId: nonEmptyString(raw.fuelId) ?? "none",
    deviceLimit: finiteNumber(raw.deviceLimit) ?? DEFAULT_DEVICE_LIMIT,
  };

  for (const key of ["enabled", "preferUse", "lockFeedRate"]) {
    const value = strictBoolean(raw[key]);
    if (value === undefined) delete result[key];
    else result[key] = value;
  }

  normalizeOptionalNumber(raw, result, "targetWatt");
  normalizeOptionalNumber(raw, result, "maxPerMin");
  if (
    result.lockFeedRate === true &&
    typeof result.maxPerMin === "number" &&
    result.maxPerMin > 0
  ) {
    const rateTenths = toFeedTenths(result.maxPerMin);
    if (rateTenths > 0) result.maxPerMin = rateTenths / 10;
  }

  return result as unknown as OscPoolConfig;
}

function defaultPools(): OscPoolConfig[] {
  return (DEFAULT_PARAMS.oscPools ?? []).map((pool) => ({ ...pool }));
}

function normalizePools(raw: unknown): OscPoolConfig[] {
  if (!Array.isArray(raw)) return defaultPools();
  const ids = new Set<string>();
  return raw
    .map((pool, index) => normalizePool(pool, index, ids))
    .filter((pool): pool is OscPoolConfig => pool !== null);
}

function normalizeManualBaseLines(raw: unknown): ManualBaseLine[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const ids = new Set<string>();
  const result: ManualBaseLine[] = [];
  raw.forEach((entry, index) => {
    if (!isRecord(entry)) return;
    const fuelId = nonEmptyString(entry.fuelId);
    const count = finiteNumber(entry.count);
    if (fuelId === undefined || count === undefined) return;
    result.push({
      ...entry,
      id: storedId(entry.id, "line", index, ids),
      fuelId,
      count,
    });
  });
  return result;
}

function normalizeFuelOverrides(
  raw: unknown,
): CalcParams["fuelOverrides"] | undefined {
  if (!isRecord(raw)) return undefined;
  const entries: Array<[string, RawRecord]> = [];
  for (const [fuelId, value] of Object.entries(raw)) {
    if (!isRecord(value)) continue;
    const override: RawRecord = { ...value };
    normalizeOptionalNumber(value, override, "power");
    normalizeOptionalNumber(value, override, "burnTime");
    entries.push([fuelId, override]);
  }
  return Object.fromEntries(entries) as CalcParams["fuelOverrides"];
}

/** 幂等地归一化计算参数；是存储、URL 和电网码进入应用的共用边界。 */
export function normalizeProfileParams(raw: unknown): CalcParams {
  const source = isRecord(raw) ? raw : {};
  const base: RawRecord = { ...DEFAULT_PARAMS, ...source };
  const result: RawRecord = {
    ...base,
    targetPower: finiteNumber(source.targetPower) ?? DEFAULT_PARAMS.targetPower,
    minBatteryPercent:
      finiteNumber(source.minBatteryPercent) ??
      DEFAULT_PARAMS.minBatteryPercent,
    maxWaste: finiteNumber(source.maxWaste) ?? DEFAULT_PARAMS.maxWaste,
    maxBranches:
      finiteNumber(source.maxBranches) ??
      DEFAULT_PARAMS.maxBranches ??
      PARAM_LIMITS.MAX_BRANCHES,
    primaryFuelId:
      nonEmptyString(source.primaryFuelId) ?? DEFAULT_PARAMS.primaryFuelId,
    secondaryFuelId:
      nonEmptyString(source.secondaryFuelId) ?? DEFAULT_PARAMS.secondaryFuelId,
    inputSourceId:
      nonEmptyString(source.inputSourceId) ?? DEFAULT_PARAMS.inputSourceId,
    factoryRegion: normalizeFactoryRegion(source.factoryRegion),
    multiFuelMode:
      typeof source.multiFuelMode === "string" &&
      MULTI_FUEL_MODES.has(source.multiFuelMode)
        ? source.multiFuelMode
        : DEFAULT_PARAMS.multiFuelMode,
    excludeBelt:
      strictBoolean(source.excludeBelt) ?? DEFAULT_PARAMS.excludeBelt,
    excludeItemGateLimiter:
      strictBoolean(source.excludeItemGateLimiter) ??
      DEFAULT_PARAMS.excludeItemGateLimiter,
    autoPlanBasePools:
      strictBoolean(source.autoPlanBasePools) ??
      DEFAULT_PARAMS.autoPlanBasePools,
    oscPools: normalizePools(source.oscPools),
  };

  for (let index = 1; index <= PARAM_LIMITS.MAX_BRANCHES; index += 1) {
    result[`phaseOffsetBranch${index}`] =
      finiteNumber(source[`phaseOffsetBranch${index}`]) ?? 0;
  }

  const manualBaseLines = normalizeManualBaseLines(source.manualBaseLines);
  if (manualBaseLines === undefined) delete result.manualBaseLines;
  else result.manualBaseLines = manualBaseLines;

  const fuelOverrides = normalizeFuelOverrides(source.fuelOverrides);
  if (fuelOverrides === undefined) delete result.fuelOverrides;
  else result.fuelOverrides = fuelOverrides;

  if (source.inputRateLimitPerMin === null) {
    result.inputRateLimitPerMin = null;
  } else {
    const inputRate = finiteNumber(source.inputRateLimitPerMin);
    if (inputRate === undefined || !INPUT_RATE_STEPS.has(inputRate)) {
      delete result.inputRateLimitPerMin;
    } else {
      result.inputRateLimitPerMin = inputRate;
    }
  }

  return result as unknown as CalcParams;
}
