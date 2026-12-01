import { GAME_CONFIG } from "../config/game";
import { SITE_CONFIG } from "../config/site";
import {
  DEFAULT_INPUT_SOURCE_ID,
  FUEL_OPTIONS,
  FUELS,
  INPUT_SOURCE_OPTIONS,
  isCustomFuel,
  PARAM_LIMITS,
  resolveFuel,
  SECONDARY_FUEL_OPTIONS,
} from "./constants";
import { toFeedTenths } from "./poolFeedSplit";

const SHARE_PARAM_KEY = "p";
const BASE52_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const BASE52_LOOKUP = new Map(
  BASE52_ALPHABET.split("").map((char, idx) => [char, idx]),
);

const PRIMARY_FUEL_BITS = 5;
const SECONDARY_FUEL_BITS = 5;
const MAX_WASTE_BITS = 12;
const MIN_BATTERY_BITS = 7;
const TARGET_POWER_BITS = 15;
/** 历史 targetPower 槽位的上限；更大的值走尾部 targetPowerWide 扩展字段 */
const LEGACY_TARGET_POWER_MAX = 32767;
/** 尾部扩展：目标功率超过 32767 时写入（16 bit，最大 65535） */
const TARGET_POWER_WIDE_BITS = 16;
/** 自定义震荡热能池：最多分享 4 条；投料量按 0.1 个/分精度编码 */
const POOL_SLOTS = GAME_CONFIG.share.poolSlots;
const BASE_SLOTS = GAME_CONFIG.share.baseSlots;

const INPUT_SOURCE_BITS = 2;
const MAX_BRANCHES_BITS = 3;
const EXCLUDE_BELT_BITS = 2;
/** 排除物品准入口限速器：可选布尔；缺失/false=限速求解，true=忽略限速 */
const EXCLUDE_ITEM_GATE_LIMITER_BITS = 2;
const PHASE_OFFSET_BITS = 5;
const HAS_OVERRIDES_BITS = 2;
const OVERRIDE_POWER_BITS = 15;
const OVERRIDE_BURN_TIME_BITS = 9;
/** 准入口限速：0=不限速(缺失)；合法档 0/6/12/18/24/30 编码为 value+1 */
const INPUT_RATE_LIMIT_BITS = 6;
const INPUT_RATE_LIMIT_MISSING = 0;
const INPUT_RATE_LIMIT_STEPS = new Set([0, 6, 12, 18, 24, 30]);
/** Legacy SHARE_FIELDS middle slots: only branches 1–3. Branch 4 is appended at the tail. */
const LEGACY_PHASE_OFFSET_BRANCH_COUNT = 3;
const PHASE_OFFSET_FIELD_KEYS = Array.from(
  { length: LEGACY_PHASE_OFFSET_BRANCH_COUNT },
  (_, index) => `phaseOffsetBranch${index + 1}`,
);
const PHASE_OFFSET_BRANCH4_KEY = "phaseOffsetBranch4";

const toBase52 = (value: bigint | number): string | null => {
  let num = BigInt(value);
  if (num < 0n) return null;
  if (num === 0n) return BASE52_ALPHABET[0];
  let out = "";
  while (num > 0n) {
    const idx = Number(num % 52n);
    out = BASE52_ALPHABET[idx] + out;
    num /= 52n;
  }
  return out;
};

const fromBase52 = (value: unknown): bigint | null => {
  if (!value || typeof value !== "string") return null;
  let num = 0n;
  for (let i = 0; i < value.length; i++) {
    const idx = BASE52_LOOKUP.get(value[i]);
    if (idx === undefined) return null;
    num = num * 52n + BigInt(idx);
  }
  return num;
};

const isValidNonNegativeInt = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 0;

const defaultInputIndex = INPUT_SOURCE_OPTIONS.findIndex(
  (source) => source.id === DEFAULT_INPUT_SOURCE_ID,
);

const maxValueFromBits = (bits: number): number => 2 ** bits - 1;
const bitMaskFromBits = (bits: number): bigint => (1n << BigInt(bits)) - 1n;

const encodeOptionIndex = (
  options: { id: string }[],
  id: unknown,
  fallbackIndex: number = -1,
): number => {
  const resolvedId = typeof id === "string" && id ? id : null;
  const index = options.findIndex((item) => item.id === resolvedId);
  if (index >= 0) return index;
  return fallbackIndex;
};

const decodeOptionId = (
  options: { id: string }[],
  index: number,
): string | null => {
  if (!isValidNonNegativeInt(index)) return null;
  if (index >= options.length) return null;
  const id = options[index]?.id;
  return typeof id === "string" && id ? id : null;
};

const assertOptionsFitBits = (
  name: string,
  options: unknown[],
  bits: number,
): void => {
  if (options.length - 1 > maxValueFromBits(bits)) {
    throw new Error(`Share field "${name}" exceeds bit capacity`);
  }
};

interface NumberFieldConfig {
  index?: number;
  key: string;
  bits: number;
  min?: number;
  max: number;
  optional?: boolean;
  missingRawValue?: number;
}

interface OptionFieldConfig {
  index?: number;
  key: string;
  bits: number;
  options: { id: string }[];
  fallbackIndex?: number;
  optional?: boolean;
  missingRawValue?: number;
}

interface BooleanFieldConfig {
  index?: number;
  key: string;
  bits?: number;
  optional?: boolean;
  missingRawValue?: number;
}

interface ShareField {
  index: number;
  key: string;
  bits: number;
  mask: bigint;
  maxEncodedValue: number;
  optional: boolean;
  missingRawValue: number;
  encode: (value: unknown) => number | null;
  decode: (value: number) => unknown;
}

const createNumberField = ({
  index,
  key,
  bits,
  min = 0,
  max,
  optional = false,
  missingRawValue = 0,
}: NumberFieldConfig): ShareField => {
  const maxEncodedValue = maxValueFromBits(bits);
  return {
    index: index ?? 0,
    key,
    bits,
    mask: bitMaskFromBits(bits),
    maxEncodedValue,
    optional,
    missingRawValue,
    encode: (value) => {
      if (optional && (value === undefined || value === null || value === "")) {
        return missingRawValue;
      }
      const rounded = Math.round(Number(value));
      if (!isValidNonNegativeInt(rounded)) return null;
      if (rounded < min || rounded > max) return null;
      if (rounded > maxEncodedValue) return null;
      return rounded;
    },
    decode: (value) => {
      if (!isValidNonNegativeInt(value)) return null;
      if (value < min || value > max) return null;
      return value;
    },
  };
};

const createOptionField = ({
  index,
  key,
  bits,
  options,
  fallbackIndex = -1,
  optional = false,
  missingRawValue = 0,
}: OptionFieldConfig): ShareField => {
  assertOptionsFitBits(key, options, bits);
  const maxEncodedValue = maxValueFromBits(bits);
  return {
    index: index ?? 0,
    key,
    bits,
    mask: bitMaskFromBits(bits),
    maxEncodedValue,
    optional,
    missingRawValue,
    encode: (value) => {
      const encoded = encodeOptionIndex(options, value, fallbackIndex);
      if (!isValidNonNegativeInt(encoded) || encoded > maxEncodedValue)
        return null;
      return encoded;
    },
    decode: (value) => decodeOptionId(options, value),
  };
};

const createBooleanField = ({
  index,
  key,
  bits = 2,
  optional = false,
  missingRawValue = 0,
}: BooleanFieldConfig): ShareField => {
  const maxEncodedValue = maxValueFromBits(bits);
  return {
    index: index ?? 0,
    key,
    bits,
    mask: bitMaskFromBits(bits),
    maxEncodedValue,
    optional,
    missingRawValue,
    encode: (value) => {
      if (value === true) return 1;
      if (value === false) return 2;
      if (optional && (value === undefined || value === null))
        return missingRawValue;
      return null;
    },
    decode: (value) => {
      if (optional && value === missingRawValue) return null;
      if (value === 1) return true;
      if (value === 2) return false;
      return null;
    },
  };
};

const assignFieldIndices = (fields: ShareField[]): ShareField[] =>
  fields.map((field, index) => ({ ...field, index }));
const clampMaxBranches = (value: unknown): number => {
  const numeric = Math.round(Number(value));
  if (!Number.isFinite(numeric)) return PARAM_LIMITS.MAX_BRANCHES;
  return Math.min(
    PARAM_LIMITS.MAX_BRANCHES,
    Math.max(PARAM_LIMITS.MIN_BRANCHES, numeric),
  );
};

const getPhaseOffsetBranchIndex = (key: string): number | null => {
  const match = /^phaseOffsetBranch(\d+)$/.exec(key);
  if (!match) return null;
  const index = Number(match[1]);
  return Number.isInteger(index) && index > 0 ? index : null;
};

// Keep field order stable for backward compatibility; add new fields only at the end.
const SHARE_FIELDS = assignFieldIndices([
  createOptionField({
    key: "primaryFuelId",
    bits: PRIMARY_FUEL_BITS,
    options: FUEL_OPTIONS,
  }),
  createOptionField({
    key: "secondaryFuelId",
    bits: SECONDARY_FUEL_BITS,
    options: SECONDARY_FUEL_OPTIONS,
  }),
  createNumberField({
    key: "maxWaste",
    bits: MAX_WASTE_BITS,
    max: PARAM_LIMITS.MAX_MAX_WASTE,
  }),
  createNumberField({
    key: "minBatteryPercent",
    bits: MIN_BATTERY_BITS,
    max: PARAM_LIMITS.MAX_BATTERY_PERCENT,
  }),
  createNumberField({
    key: "targetPower",
    bits: TARGET_POWER_BITS,
    // 历史 15 bit 槽位：超过 32767 的目标功率写进尾部 targetPowerWide
    max: LEGACY_TARGET_POWER_MAX,
  }),
  createOptionField({
    key: "inputSourceId",
    bits: INPUT_SOURCE_BITS,
    options: INPUT_SOURCE_OPTIONS,
    fallbackIndex: defaultInputIndex,
  }),
  createNumberField({
    key: "maxBranches",
    bits: MAX_BRANCHES_BITS,
    min: PARAM_LIMITS.MIN_BRANCHES,
    max: PARAM_LIMITS.MAX_BRANCHES,
    optional: true,
    missingRawValue: 0,
  }),
  createBooleanField({
    key: "excludeBelt",
    bits: EXCLUDE_BELT_BITS,
    optional: true,
    missingRawValue: 0,
  }),
  ...PHASE_OFFSET_FIELD_KEYS.map((key) =>
    createNumberField({
      key,
      bits: PHASE_OFFSET_BITS,
      min: PARAM_LIMITS.MIN_PHASE_OFFSET_CELLS,
      max: PARAM_LIMITS.MAX_PHASE_OFFSET_CELLS,
      optional: true,
      missingRawValue: 0,
    }),
  ),
  createNumberField({
    key: "_hasOverrides",
    bits: HAS_OVERRIDES_BITS,
    max: 3,
    optional: true,
    missingRawValue: 0,
  }),
  createNumberField({
    key: "_primaryPowerOverride",
    bits: OVERRIDE_POWER_BITS,
    max: LEGACY_TARGET_POWER_MAX,
    optional: true,
    missingRawValue: 0,
  }),
  createNumberField({
    key: "_primaryBurnTimeOverride",
    bits: OVERRIDE_BURN_TIME_BITS,
    max: PARAM_LIMITS.MAX_BURN_TIME,
    optional: true,
    missingRawValue: 0,
  }),
  createNumberField({
    key: "_secondaryPowerOverride",
    bits: OVERRIDE_POWER_BITS,
    max: LEGACY_TARGET_POWER_MAX,
    optional: true,
    missingRawValue: 0,
  }),
  createNumberField({
    key: "_secondaryBurnTimeOverride",
    bits: OVERRIDE_BURN_TIME_BITS,
    max: PARAM_LIMITS.MAX_BURN_TIME,
    optional: true,
    missingRawValue: 0,
  }),
  // 末尾追加：物品准入口限速档位（遗留可选字段，求解不再读取）
  {
    index: 0,
    key: "inputRateLimitPerMin",
    bits: INPUT_RATE_LIMIT_BITS,
    mask: bitMaskFromBits(INPUT_RATE_LIMIT_BITS),
    maxEncodedValue: maxValueFromBits(INPUT_RATE_LIMIT_BITS),
    optional: true,
    missingRawValue: INPUT_RATE_LIMIT_MISSING,
    encode: (value: unknown): number | null => {
      if (value === undefined || value === null || value === "") {
        return INPUT_RATE_LIMIT_MISSING;
      }
      const rounded = Math.round(Number(value));
      if (!isValidNonNegativeInt(rounded)) return null;
      if (!INPUT_RATE_LIMIT_STEPS.has(rounded)) return null;
      const encoded = rounded + 1;
      if (encoded > maxValueFromBits(INPUT_RATE_LIMIT_BITS)) return null;
      return encoded;
    },
    decode: (value: number): number | null => {
      if (!isValidNonNegativeInt(value)) return null;
      if (value === INPUT_RATE_LIMIT_MISSING) return null;
      const perMin = value - 1;
      if (!INPUT_RATE_LIMIT_STEPS.has(perMin)) return null;
      return perMin;
    },
  } as ShareField,
  // 排除物品准入口限速器（缺失→合并默认 false=限速求解；true=忽略限速）
  createBooleanField({
    key: "excludeItemGateLimiter",
    bits: EXCLUDE_ITEM_GATE_LIMITER_BITS,
    optional: true,
    missingRawValue: 0,
  }),
  // 自动规划常驻供电（缺失→undefined→旧默认 floor；true/false 显式）
  createBooleanField({
    key: "autoPlanBasePools",
    bits: 2,
    optional: true,
    missingRawValue: 0,
  }),
  // 多燃料震荡模式：0=missing→省略（App 默认 auto）；1=auto 2=legacy 3=mixed 4=primaryOnly 5=secondaryOnly
  {
    index: 0,
    key: "multiFuelMode",
    bits: 3,
    mask: bitMaskFromBits(3),
    maxEncodedValue: maxValueFromBits(3),
    optional: true,
    missingRawValue: 0,
    encode: (value: unknown): number | null => {
      if (value === undefined || value === null || value === "") return 0;
      if (typeof value !== "string") return null;
      const map: Record<string, number> = {
        auto: 1,
        legacy: 2,
        mixed: 3,
        primaryOnly: 4,
        secondaryOnly: 5,
      };
      const raw = map[value];
      return raw == null ? null : raw;
    },
    decode: (value: number): string | null => {
      if (!isValidNonNegativeInt(value)) return null;
      if (value === 0) return null; // missing → omit → DEFAULT auto
      const rev: Record<number, string> = {
        1: "auto",
        2: "legacy",
        3: "mixed",
        4: "primaryOnly",
        5: "secondaryOnly",
      };
      return rev[value] ?? null;
    },
  } as ShareField,
  // 建设地区：0=missing→omit→App 默认 free；1=valley 2=wuling 3=free(显式)
  {
    index: 0,
    key: "factoryRegion",
    bits: 2,
    mask: bitMaskFromBits(2),
    maxEncodedValue: maxValueFromBits(2),
    optional: true,
    missingRawValue: 0,
    encode: (value: unknown): number | null => {
      if (value === undefined || value === null || value === "") return 0;
      if (typeof value !== "string") return null;
      const map: Record<string, number> = {
        valley: 1,
        wuling: 2,
        free: 3,
      };
      const raw = map[value];
      return raw == null ? null : raw;
    },
    decode: (value: number): string | null => {
      if (!isValidNonNegativeInt(value)) return null;
      if (value === 0) return null; // missing → omit → DEFAULT free
      const rev: Record<number, string> = {
        1: "valley",
        2: "wuling",
        3: "free",
      };
      return rev[value] ?? null;
    },
  } as ShareField,
  // v1.11.1: branch-4 phase is OPTIONAL and appended at the tail only.
  createNumberField({
    key: PHASE_OFFSET_BRANCH4_KEY,
    bits: PHASE_OFFSET_BITS,
    min: PARAM_LIMITS.MIN_PHASE_OFFSET_CELLS,
    max: PARAM_LIMITS.MAX_PHASE_OFFSET_CELLS,
    optional: true,
    missingRawValue: 0,
  }),
  // 目标功率扩展槽（>32767 时写入；0=缺失→用历史 15 bit 槽）
  createNumberField({
    key: "targetPowerWide",
    bits: TARGET_POWER_WIDE_BITS,
    max: PARAM_LIMITS.MAX_TARGET_POWER,
    optional: true,
    missingRawValue: 0,
  }),
  // 自定义震荡热能池（可选组）：1 + 4×(燃料5 + 投料量0.1×10bit + 设备7 + 启用1)
  createBooleanField({
    key: "_hasPools",
    bits: 2,
    optional: true,
    missingRawValue: 0,
  }),
  ...Array.from({ length: POOL_SLOTS }, (_, i) => [
    createOptionField({
      key: `pool${i + 1}Fuel`,
      bits: PRIMARY_FUEL_BITS,
      options: FUEL_OPTIONS,
      fallbackIndex: 0,
      optional: true,
      missingRawValue: 0,
    }),
    createNumberField({
      key: `pool${i + 1}Rate`,
      bits: 10,
      max: 1023,
      optional: true,
      missingRawValue: 0,
    }),
    createNumberField({
      key: `pool${i + 1}Limit`,
      bits: 7,
      max: 127,
      optional: true,
      missingRawValue: 0,
    }),
    createBooleanField({
      key: `pool${i + 1}Enabled`,
      bits: 2,
      optional: true,
      missingRawValue: 0,
    }),
  ]).flat(),
  // 手动常驻行（可选组）：1 + 4×(燃料5 + 台数4)
  createBooleanField({
    key: "_hasBase",
    bits: 2,
    optional: true,
    missingRawValue: 0,
  }),
  ...Array.from({ length: BASE_SLOTS }, (_, i) => [
    createOptionField({
      key: `base${i + 1}Fuel`,
      bits: PRIMARY_FUEL_BITS,
      options: FUEL_OPTIONS,
      fallbackIndex: 0,
      optional: true,
      missingRawValue: 0,
    }),
    createNumberField({
      key: `base${i + 1}Count`,
      bits: 4,
      max: 15,
      optional: true,
      missingRawValue: 0,
    }),
  ]).flat(),
]);

// Append-only extension. IEEE-754 words preserve pool rates without rounding.
const WIDE_CONFIG_FIELDS = [
  createBooleanField({
    key: "_wideConfig",
    optional: true,
    missingRawValue: 0,
  }),
  ...Array.from({ length: POOL_SLOTS }, (_, i) => [
    createNumberField({
      key: `widePool${i + 1}RateHigh`,
      bits: 32,
      max: 2 ** 32 - 1,
      optional: true,
    }),
    createNumberField({
      key: `widePool${i + 1}RateLow`,
      bits: 32,
      max: 2 ** 32 - 1,
      optional: true,
    }),
    createNumberField({
      key: `widePool${i + 1}Limit`,
      bits: 53,
      max: Number.MAX_SAFE_INTEGER,
      optional: true,
    }),
  ]).flat(),
  ...Array.from({ length: BASE_SLOTS }, (_, i) =>
    createNumberField({
      key: `wideBase${i + 1}Count`,
      bits: 53,
      max: Number.MAX_SAFE_INTEGER,
      optional: true,
    }),
  ),
];
/** 只在零投料、零台数或显式空数组有用户意图时追加的可选草稿附录。 */
const DRAFT_STATE_FIELDS = [
  createBooleanField({
    key: "_hasDraftPools",
    optional: true,
    missingRawValue: 0,
  }),
  createBooleanField({
    key: "_hasDraftBase",
    optional: true,
    missingRawValue: 0,
  }),
  ...Array.from({ length: POOL_SLOTS }, (_, index) =>
    createBooleanField({
      key: `pool${index + 1}HasDraft`,
      optional: true,
      missingRawValue: 0,
    }),
  ),
  ...Array.from({ length: BASE_SLOTS }, (_, index) =>
    createBooleanField({
      key: `base${index + 1}HasDraft`,
      optional: true,
      missingRawValue: 0,
    }),
  ),
];

const LAYOUT_FIELDS = [
  ...[...SHARE_FIELDS].sort((a, b) => a.index - b.index),
  ...WIDE_CONFIG_FIELDS,
  createNumberField({
    key: "maxWasteWide",
    bits: 16,
    max: 65535,
    optional: true,
  }),
  // 旧试验偏好的兼容槽位，仍只追加在既有布局之后，不解释为锁定。
  ...Array.from({ length: POOL_SLOTS }, (_, i) =>
    createBooleanField({
      key: `pool${i + 1}PreferUse`,
      optional: true,
      missingRawValue: 0,
    }),
  ),
  // 锁定是独立可选约束，不能把旧偏好位升级成硬锁定。
  ...Array.from({ length: POOL_SLOTS }, (_, i) =>
    createBooleanField({
      key: `pool${i + 1}LockFeedRate`,
      optional: true,
      missingRawValue: 0,
    }),
  ),
  ...DRAFT_STATE_FIELDS,
];

export interface ShareParams {
  primaryFuelId?: string;
  secondaryFuelId?: string;
  maxWaste?: number;
  minBatteryPercent?: number;
  targetPower?: number;
  /** 内部：目标功率扩展槽（>32767），编解码时与 targetPower 互换 */
  targetPowerWide?: number;
  inputSourceId?: string;
  /** 物品准入口限速（个/分钟）；null/undefined = 不限速（遗留） */
  inputRateLimitPerMin?: 0 | 6 | 12 | 18 | 24 | 30 | null;
  /** 排除物品准入口限速器：缺失/false=限速求解，true=忽略限速 */
  excludeItemGateLimiter?: boolean;
  /** 自动规划常驻供电；缺失=旧默认 floor 兼容 */
  autoPlanBasePools?: boolean;
  /** 多燃料震荡模式；缺失=App 默认 auto */
  multiFuelMode?: "auto" | "legacy" | "mixed" | "primaryOnly" | "secondaryOnly";
  /** 建设地区；缺失=App 默认 free */
  factoryRegion?: "free" | "valley" | "wuling";
  maxBranches?: number;
  excludeBelt?: boolean;
  fuelOverrides?: Record<string, { power?: number; burnTime?: number }>;
  [key: string]: unknown;
}

/** 编码前保真校验：只检查当前实际承载的配置，不扩出另一套协议。 */
type SharePreservationIssue = {
  reason: "unsupported_fuel" | "uncarried_override";
  fuelId: string;
  source: string;
};

const NESTED_FUEL_IDS = new Set(FUEL_OPTIONS.map((fuel) => fuel.id));

function asSlotRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function isEncodableNestedFuel(value: unknown): value is string {
  return typeof value === "string" && NESTED_FUEL_IDS.has(value);
}

function findUncarriedOverride(
  params: ShareParams,
  fuelId: string,
  source: SharePreservationIssue["source"],
): SharePreservationIssue | null {
  // 主副燃料的覆盖值已经有独立的展开和还原字段，沿用原有实现。
  if (fuelId === params.primaryFuelId || fuelId === params.secondaryFuelId) {
    return null;
  }

  const overrides = params.fuelOverrides;
  const base = FUELS[fuelId];
  const effective = resolveFuel(fuelId, overrides);
  const fail = (): SharePreservationIssue => ({
    reason: "uncarried_override",
    fuelId,
    source,
  });
  if (!base || !effective) return fail();

  for (const field of ["power", "burnTime"] as const) {
    // 缺省覆盖与原 resolveFuel 一样回落基础值，不是被消费的差异。
    if (overrides?.[fuelId]?.[field] === undefined) continue;
    const effectiveValue = effective[field];
    if (
      typeof effectiveValue !== "number" ||
      !Number.isFinite(effectiveValue) ||
      effectiveValue !== base[field]
    ) {
      return fail();
    }
  }
  return null;
}

function findReferenceIssue(
  slot: Record<string, unknown>,
  source: SharePreservationIssue["source"],
  value: unknown,
  params: ShareParams,
): SharePreservationIssue | null {
  const quantity = Number(value ?? 0);
  // 非正值沿用原编码校验与草稿边界，不在这个检查里解释草稿语义。
  if (!Number.isFinite(quantity) || quantity <= 0) return null;
  if (!isEncodableNestedFuel(slot.fuelId)) {
    return {
      reason: "unsupported_fuel",
      fuelId: String(slot.fuelId ?? ""),
      source,
    };
  }
  return findUncarriedOverride(params, slot.fuelId, source);
}

function findSharePreservationIssue(
  params: ShareParams,
): SharePreservationIssue | null {
  const pools = Array.isArray(params.oscPools) ? params.oscPools : [];
  for (const [index, value] of pools.slice(0, POOL_SLOTS).entries()) {
    const slot = asSlotRecord(value);
    if (!slot) continue;
    const issue = findReferenceIssue(slot, "pool", slot.maxPerMin, params);
    if (issue) return { ...issue, source: `pool_${index + 1}` };
  }

  const baseLines = Array.isArray(params.manualBaseLines)
    ? params.manualBaseLines
    : [];
  for (const [index, value] of baseLines.slice(0, BASE_SLOTS).entries()) {
    const slot = asSlotRecord(value);
    if (!slot) continue;
    const issue = findReferenceIssue(slot, "base", slot.count, params);
    if (issue) return { ...issue, source: `base_${index + 1}` };
  }
  return null;
}

function hasDraftPoolIntent(value: unknown): boolean {
  const slot = asSlotRecord(value);
  return (
    slot !== undefined &&
    Number(slot.maxPerMin ?? 0) === 0 &&
    isEncodableNestedFuel(slot.fuelId)
  );
}

function hasDraftBaseIntent(value: unknown): boolean {
  const slot = asSlotRecord(value);
  return (
    slot !== undefined &&
    Number(slot.count ?? 0) === 0 &&
    isEncodableNestedFuel(slot.fuelId)
  );
}

function setDraftFlag(flat: ShareParams, key: string, present: boolean): void {
  if (present) flat[key] = true;
  else delete flat[key];
}

function appendDraftState(
  flat: ShareParams,
  params: ShareParams,
  pools: ReadonlyArray<Record<string, unknown> | undefined>,
  baseLines: ReadonlyArray<Record<string, unknown> | undefined>,
): void {
  const hasExplicitPoolArray =
    Array.isArray(params.oscPools) && pools.length === 0;
  setDraftFlag(
    flat,
    "_hasDraftPools",
    hasExplicitPoolArray || pools.some(hasDraftPoolIntent),
  );
  setDraftFlag(flat, "_hasDraftBase", baseLines.some(hasDraftBaseIntent));

  pools.forEach((slot, index) => {
    setDraftFlag(flat, `pool${index + 1}HasDraft`, hasDraftPoolIntent(slot));
  });
  baseLines.forEach((slot, index) => {
    setDraftFlag(flat, `base${index + 1}HasDraft`, hasDraftBaseIntent(slot));
  });
}

/** Flatten fuelOverrides into internal _hasOverrides / _*Override fields */
function flattenOverrides(params: ShareParams): ShareParams {
  const flat: ShareParams = { ...params };
  const ov = params.fuelOverrides;

  const primaryId = params.primaryFuelId;
  const secondaryId = params.secondaryFuelId;
  const primaryBase = primaryId ? FUELS[primaryId] : null;
  const secondaryBase =
    secondaryId && secondaryId !== "none" ? FUELS[secondaryId] : null;

  const pOv = primaryId ? ov?.[primaryId] : undefined;
  const sOv = secondaryId ? ov?.[secondaryId] : undefined;

  // 自定义燃料始终编码 override 值
  const hasPrimary =
    primaryId &&
    primaryBase &&
    (isCustomFuel(primaryId) ||
      (pOv &&
        ((pOv.power !== undefined && pOv.power !== primaryBase.power) ||
          (pOv.burnTime !== undefined &&
            pOv.burnTime !== primaryBase.burnTime))));
  const hasSecondary =
    secondaryId &&
    secondaryBase &&
    (isCustomFuel(secondaryId) ||
      (sOv &&
        ((sOv.power !== undefined && sOv.power !== secondaryBase.power) ||
          (sOv.burnTime !== undefined &&
            sOv.burnTime !== secondaryBase.burnTime))));

  const flags = (hasPrimary ? 1 : 0) | (hasSecondary ? 2 : 0);
  flat._hasOverrides = flags;

  if (hasPrimary && primaryBase) {
    flat._primaryPowerOverride = pOv?.power ?? primaryBase.power;
    flat._primaryBurnTimeOverride = pOv?.burnTime ?? primaryBase.burnTime;
  }
  if (hasSecondary && secondaryBase) {
    flat._secondaryPowerOverride = sOv?.power ?? secondaryBase.power;
    flat._secondaryBurnTimeOverride = sOv?.burnTime ?? secondaryBase.burnTime;
  }

  return flat;
}

/** Reconstruct fuelOverrides from internal _hasOverrides / _*Override fields */
function unflattenOverrides(decoded: ShareParams): void {
  const flags = Number(decoded._hasOverrides) || 0;
  delete decoded._hasOverrides;

  const primaryPower = decoded._primaryPowerOverride as number | undefined;
  const primaryBurn = decoded._primaryBurnTimeOverride as number | undefined;
  const secondaryPower = decoded._secondaryPowerOverride as number | undefined;
  const secondaryBurn = decoded._secondaryBurnTimeOverride as
    | number
    | undefined;
  delete decoded._primaryPowerOverride;
  delete decoded._primaryBurnTimeOverride;
  delete decoded._secondaryPowerOverride;
  delete decoded._secondaryBurnTimeOverride;

  if (flags === 0) return;

  const overrides: Record<string, { power?: number; burnTime?: number }> = {};
  const primaryId = decoded.primaryFuelId;
  const secondaryId = decoded.secondaryFuelId;

  if (
    flags & 1 &&
    primaryId &&
    primaryPower !== undefined &&
    primaryBurn !== undefined
  ) {
    overrides[primaryId] = { power: primaryPower, burnTime: primaryBurn };
  }
  if (
    flags & 2 &&
    secondaryId &&
    secondaryId !== "none" &&
    secondaryPower !== undefined &&
    secondaryBurn !== undefined
  ) {
    overrides[secondaryId] = { power: secondaryPower, burnTime: secondaryBurn };
  }

  if (Object.keys(overrides).length > 0) {
    decoded.fuelOverrides = overrides;
  }
}

export function encodeShareParams(params: ShareParams | null): string | null {
  if (!params) return null;
  // 对实际承载的配置无法证明保真时，只允许走原有失败路径。
  if (findSharePreservationIssue(params)) return null;
  const flat = flattenOverrides(params);
  // v1.11.1: keep historical bit slots but always encode the wide-window values.
  flat.maxWaste = 1000;
  flat.maxWasteWide =
    Number(params.maxWaste) > GAME_CONFIG.solver.maxWaste
      ? Number(params.maxWaste)
      : 0;
  flat.minBatteryPercent = 5;
  flat.maxBranches = 4;
  // 目标功率超过历史 15 bit 上限时，历史槽写 32767，真值写尾部扩展槽
  if (Number(flat.targetPower) > LEGACY_TARGET_POWER_MAX) {
    flat.targetPowerWide = Number(flat.targetPower);
    flat.targetPower = LEGACY_TARGET_POWER_MAX;
  } else {
    flat.targetPowerWide = 0;
  }
  const activeBranchCount = clampMaxBranches(flat.maxBranches);

  // 自定义震荡热能池
  const pools = Array.isArray((params as { oscPools?: unknown[] }).oscPools)
    ? (
        (params as { oscPools?: unknown[] }).oscPools as Array<
          Record<string, unknown>
        >
      ).slice(0, POOL_SLOTS)
    : [];
  flat._hasPools = pools.length > 0;
  let needsWideConfig = false;
  for (let i = 0; i < POOL_SLOTS; i += 1) {
    const slot = pools[i];
    const idx = i + 1;
    flat[`pool${idx}Fuel`] = slot?.fuelId ?? FUEL_OPTIONS[0].id;
    const rate = Number(slot?.maxPerMin ?? 0);
    const limit = Number(slot?.deviceLimit ?? GAME_CONFIG.device.budget);
    if (
      !Number.isFinite(rate) ||
      rate < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1
    )
      return null;
    const legacyRate = Math.min(1023, Math.round(rate * 10));
    flat[`pool${idx}Rate`] = legacyRate;
    flat[`pool${idx}Limit`] = Math.min(127, limit);
    needsWideConfig ||= rate !== legacyRate / 10 || limit > 127;
    const bytes = new DataView(new ArrayBuffer(8));
    bytes.setFloat64(0, rate);
    flat[`widePool${idx}RateHigh`] = bytes.getUint32(0);
    flat[`widePool${idx}RateLow`] = bytes.getUint32(4);
    flat[`widePool${idx}Limit`] = limit;
    flat[`pool${idx}Enabled`] = slot ? slot.enabled !== false : false;
    flat[`pool${idx}PreferUse`] = slot?.preferUse === true ? true : undefined;
    flat[`pool${idx}LockFeedRate`] =
      slot?.lockFeedRate === true ? true : undefined;
  }

  // 手动常驻行
  const baseLines = Array.isArray(
    (params as { manualBaseLines?: unknown[] }).manualBaseLines,
  )
    ? (
        (params as { manualBaseLines?: unknown[] }).manualBaseLines as Array<
          Record<string, unknown>
        >
      ).slice(0, BASE_SLOTS)
    : [];
  flat._hasBase = baseLines.length > 0;
  for (let i = 0; i < BASE_SLOTS; i += 1) {
    const slot = baseLines[i];
    const idx = i + 1;
    flat[`base${idx}Fuel`] = slot?.fuelId ?? FUEL_OPTIONS[0].id;
    const count = Number(slot?.count ?? 0);
    if (!Number.isSafeInteger(count) || count < 0) return null;
    flat[`base${idx}Count`] = Math.min(15, count);
    flat[`wideBase${idx}Count`] = count;
    needsWideConfig ||= count > 15;
  }
  flat._wideConfig = needsWideConfig ? true : undefined;
  if (!needsWideConfig) {
    for (const field of WIDE_CONFIG_FIELDS) delete flat[field.key];
  }
  appendDraftState(flat, params, pools, baseLines);

  let packed = 0n;
  let offset = 0n;

  for (const field of LAYOUT_FIELDS) {
    const phaseOffsetIndex = getPhaseOffsetBranchIndex(field.key);
    const isInactivePhaseOffset =
      phaseOffsetIndex != null && phaseOffsetIndex > activeBranchCount;
    const sourceValue = isInactivePhaseOffset
      ? field.missingRawValue
      : flat[field.key];
    const encodedValue = field.encode(sourceValue);
    if (!isValidNonNegativeInt(encodedValue)) return null;
    if (encodedValue > field.maxEncodedValue) return null;

    packed |= BigInt(encodedValue) << offset;
    offset += BigInt(field.bits);
  }

  return toBase52(packed);
}

export function decodeShareParams(value: unknown): ShareParams | null {
  if (!value || typeof value !== "string") return null;
  let cursor = fromBase52(value);
  if (cursor === null) return null;

  const decoded: ShareParams = {};

  for (const field of LAYOUT_FIELDS) {
    const rawValue = Number(cursor & field.mask);
    cursor >>= BigInt(field.bits);

    const decodedValue = field.decode(rawValue);
    if (decodedValue === null || decodedValue === undefined) {
      if (field.optional && rawValue === field.missingRawValue) continue;
      return null;
    }

    decoded[field.key] = decodedValue;
  }

  const activeBranchCount = clampMaxBranches(decoded.maxBranches);
  for (const key of PHASE_OFFSET_FIELD_KEYS) {
    const index = getPhaseOffsetBranchIndex(key);
    if (index != null && index > activeBranchCount) {
      delete decoded[key];
    }
  }

  // Restore exact values before constructing the public configuration.
  if (decoded._wideConfig === true) {
    for (let i = 1; i <= POOL_SLOTS; i += 1) {
      const bytes = new DataView(new ArrayBuffer(8));
      bytes.setUint32(0, Number(decoded[`widePool${i}RateHigh`]) || 0);
      bytes.setUint32(4, Number(decoded[`widePool${i}RateLow`]) || 0);
      const rate = bytes.getFloat64(0);
      if (!Number.isFinite(rate) || rate < 0) return null;
      decoded[`pool${i}Rate`] = rate;
      decoded[`pool${i}Limit`] = decoded[`widePool${i}Limit`];
    }
    for (let i = 1; i <= BASE_SLOTS; i += 1) {
      decoded[`base${i}Count`] = decoded[`wideBase${i}Count`];
    }
  }

  // 自定义震荡热能池
  if (decoded._hasPools === true || decoded._hasDraftPools === true) {
    const pools: Array<Record<string, unknown>> = [];
    for (let i = 1; i <= POOL_SLOTS; i += 1) {
      const fuel = decoded[`pool${i}Fuel`];
      const rate = Number(decoded[`pool${i}Rate`]) || 0;
      const limit =
        Number(decoded[`pool${i}Limit`]) || GAME_CONFIG.device.budget;
      const enabled = decoded[`pool${i}Enabled`] !== false;
      const locked = decoded[`pool${i}LockFeedRate`] === true;
      const originalRate = decoded._wideConfig === true ? rate : rate / 10;
      if (
        typeof fuel === "string" &&
        (rate > 0 || decoded[`pool${i}HasDraft`] === true)
      ) {
        pools.push({
          id: `pool_${i}`,
          fuelId: fuel,
          enabled,
          deviceLimit: limit,
          maxPerMin: locked ? toFeedTenths(originalRate) / 10 : originalRate,
          preferUse: decoded[`pool${i}PreferUse`] === true,
          lockFeedRate: locked,
        });
      }
    }
    if (pools.length > 0) decoded.oscPools = pools;
    else if (decoded._hasDraftPools === true) decoded.oscPools = [];
  }
  for (let i = 1; i <= POOL_SLOTS; i += 1) {
    delete decoded[`pool${i}Fuel`];
    delete decoded[`pool${i}Rate`];
    delete decoded[`pool${i}Limit`];
    delete decoded[`pool${i}Enabled`];
    delete decoded[`pool${i}PreferUse`];
    delete decoded[`pool${i}LockFeedRate`];
    delete decoded[`pool${i}HasDraft`];
  }
  delete decoded._hasPools;
  delete decoded._hasDraftPools;

  // 手动常驻行
  if (decoded._hasBase === true || decoded._hasDraftBase === true) {
    const lines: Array<Record<string, unknown>> = [];
    for (let i = 1; i <= BASE_SLOTS; i += 1) {
      const fuel = decoded[`base${i}Fuel`];
      const count = Number(decoded[`base${i}Count`]) || 0;
      if (
        typeof fuel === "string" &&
        (count > 0 || decoded[`base${i}HasDraft`] === true)
      ) {
        lines.push({ id: `mbl_${i}`, fuelId: fuel, count });
      }
    }
    if (lines.length > 0) decoded.manualBaseLines = lines;
  }
  for (let i = 1; i <= BASE_SLOTS; i += 1) {
    delete decoded[`base${i}Fuel`];
    delete decoded[`base${i}Count`];
    delete decoded[`base${i}HasDraft`];
  }
  delete decoded._hasBase;
  delete decoded._hasDraftBase;
  for (const field of WIDE_CONFIG_FIELDS) delete decoded[field.key];

  unflattenOverrides(decoded);
  // 目标功率扩展槽：有值就覆盖历史 15 bit 槽
  const widePower = Number(decoded.targetPowerWide);
  delete decoded.targetPowerWide;
  if (Number.isFinite(widePower) && widePower > LEGACY_TARGET_POWER_MAX) {
    decoded.targetPower = widePower;
  }
  // v1.11.1: keep historical bit slots on the wire, but lock solver-window values.
  decoded.maxWaste = 1000;
  if (Number(decoded.maxWasteWide) > GAME_CONFIG.solver.maxWaste)
    decoded.maxWaste = Number(decoded.maxWasteWide);
  delete decoded.maxWasteWide;
  decoded.minBatteryPercent = 5;
  decoded.maxBranches = 4;
  return decoded;
}

/** 本地原生应用与测试页不能把 localhost 当作可分享的公开地址。 */
export const CANONICAL_WEB_ORIGIN = SITE_CONFIG.canonicalOrigin;

export function getShareBaseUrl(): string {
  if (typeof window === "undefined") return CANONICAL_WEB_ORIGIN;
  const { protocol, origin, hostname } = window.location;
  if (
    protocol === "capacitor:" ||
    protocol === "ionic:" ||
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname.endsWith(".localhost")
  ) {
    return CANONICAL_WEB_ORIGIN;
  }
  return origin;
}

export function getShareParamsFromUrl(): ShareParams | null {
  if (typeof window === "undefined") return null;

  const params = new URLSearchParams(window.location.search);
  const token = params.get(SHARE_PARAM_KEY);
  return decodeShareParams(token);
}

export function buildShareUrl(params: ShareParams): string | null {
  const token = encodeShareParams(params);
  if (!token) return null;
  const base = getShareBaseUrl();
  const url = new URL(base.endsWith("/") ? base : `${base}/`);
  url.searchParams.set(SHARE_PARAM_KEY, token);
  if (typeof window !== "undefined") {
    const current = new URLSearchParams(window.location.search);
    current.forEach((value, key) => {
      if (key !== SHARE_PARAM_KEY && !url.searchParams.has(key)) {
        url.searchParams.set(key, value);
      }
    });
  }
  return url.toString();
}

export { SHARE_PARAM_KEY };
