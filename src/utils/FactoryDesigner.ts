import { GAME_CONFIG } from "../config/game";
import type {
  BasePowerDetails,
  CalcParams,
  FactoryRegion,
  ManualBaseLine,
  OscillatingBranch,
  SolutionResult,
  UnifiedFuelBOMItem,
} from "../types/calc";
import {
  MIN_BATTERY_CUTOFF,
  SEARCH_MAX_WASTE,
  type SudokuDecisionMatrix,
} from "../types/matrix";
import type { Fuel } from "./constants";
import {
  CONSTANTS,
  DEFAULT_INPUT_SOURCE_ID,
  generateValidDenominators,
  INPUT_SOURCES,
  PARAM_LIMITS,
  POOL_INPUT_BUFFER,
  resolveFuel,
} from "./constants";
import { buildSudokuDecisionMatrix } from "./decisionMatrix";
import {
  type BranchLimiterPlan,
  branchArrivalTimes,
  branchGatePeriodSlots,
  buildBranchLimiterOptions,
  getBeltThroughput,
  getEffectiveInput,
  splitPathOfDenominator,
} from "./inputRate";
import {
  DEFAULT_DEVICE_LIMIT,
  normalizeDeviceLimit,
  poolPowerForRate,
} from "./oscBudget";
import {
  isFuelLimiterSupported,
  normalizeFactoryRegion,
} from "./regionLimiter";

export type FactoryDesignerParams = CalcParams;

/** Number of full oscillation periods to run before sampling steady-state behavior */
const WARMUP_CYCLES = 2;

/**
 * Hard cap on LCM cycle period (seconds). Prevents OOM from huge timeline arrays
 * when sparse high-power fuels yield enormous multi-branch LCMs (EDGE-01).
 */
const MAX_SIMULATION_DURATION = GAME_CONFIG.solver.maxSimulationDuration;

/**
 * Theory-stage prune: single-branch feed interval above this (seconds) cannot
 * sustain battery under realistic minBatteryPercent; skip before simulateCycle.
 */
const MAX_BRANCH_INTERVAL = GAME_CONFIG.solver.maxBranchInterval;

/** Absolute ceiling on timeline sample count (seconds of sim wall-clock). */
const MAX_TIMELINE_SAMPLES = 4000;

const PART_FACE = {
  UP: "UP",
  DOWN: "DOWN",
  LEFT: "LEFT",
  RIGHT: "RIGHT",
} as const;

const PART_FUNCTION = {
  INPUT: "INPUT",
  OUTPUT: "OUTPUT",
  RECYCLE: "RECYCLE",
} as const;

function createPart(
  partId: string,
  face: string | null,
  partFunction: string | null = null,
): Record<string, unknown> {
  if (partFunction) {
    const part: Record<string, unknown> = { partId, function: partFunction };
    if (face != null) part.face = face;
    return part;
  }
  return { partId, face };
}

export function buildBranchBlueprint(
  threeWay: number,
  twoWay: number,
  excludeBelt: boolean = false,
): (Record<string, unknown> | null)[][] {
  const totalColumns = 1 + threeWay + twoWay + 1;
  const grid = Array.from({ length: 5 }, () =>
    Array(totalColumns).fill(null),
  ) as (Record<string, unknown> | null)[][];

  // Row 3: Input -> splitters -> thermal bank
  grid[2][0] = createPart("input_source", null, PART_FUNCTION.INPUT);
  let col = 1;

  for (let i = 0; i < threeWay; i += 1) {
    grid[2][col] = createPart("splitter", PART_FACE.RIGHT);
    grid[0][col] = createPart("converger", PART_FACE.LEFT);
    grid[4][col] = createPart("converger", PART_FACE.LEFT);
    if (excludeBelt) {
      grid[1][col] = createPart("converger", PART_FACE.UP);
      grid[3][col] = createPart("converger", PART_FACE.DOWN);
    } else {
      grid[1][col] = createPart("belt", PART_FACE.UP);
      grid[3][col] = createPart("belt", PART_FACE.DOWN);
    }
    col += 1;
  }

  for (let i = 0; i < twoWay; i += 1) {
    grid[2][col] = createPart("splitter", PART_FACE.RIGHT);
    grid[0][col] = createPart("converger", PART_FACE.LEFT);
    if (excludeBelt) {
      grid[1][col] = createPart("converger", PART_FACE.UP);
    } else {
      grid[1][col] = createPart("belt", PART_FACE.UP);
    }
    col += 1;
  }

  grid[2][col] = createPart("thermal_bank", null, PART_FUNCTION.OUTPUT);

  grid[0][0] = createPart("recycle_source", null, PART_FUNCTION.RECYCLE);
  if (grid[4].some((cell) => cell !== null)) {
    grid[4][0] = createPart("recycle_source", null, PART_FUNCTION.RECYCLE);
  }

  if (!excludeBelt) {
    for (let idx = totalColumns - 1; idx >= 0; idx -= 1) {
      if ((grid[0][idx] as Record<string, unknown>)?.partId === "converger") {
        grid[0][idx] = createPart("left_turn_belt", PART_FACE.UP);
        break;
      }
    }
    for (let idx = totalColumns - 1; idx >= 0; idx -= 1) {
      if ((grid[4][idx] as Record<string, unknown>)?.partId === "converger") {
        grid[4][idx] = createPart("right_turn_belt", PART_FACE.DOWN);
        break;
      }
    }
  }

  return grid;
}

interface OscillatingSolutionInput {
  branches: Array<{
    denominator: number;
    phaseOffsetCells?: number;
    power?: number;
    blueprint?: (Record<string, unknown> | null)[][];
    limiterSpeed?: number | null;
    requiresLimiter?: boolean;
    localDenominator?: number;
    branchInterval?: number;
    splitterCount?: { split2: number; split3: number; total: number };
    description?: string;
    fuelId?: string;
    fuel?: Fuel;
  }>;
  fuel: Fuel;
  isPrimary: boolean;
  isMixed?: boolean;
  avgPower: number;
  waste: number;
  variance: number;
  period: number;
  minBattery: number;
  minBatteryPercent: number;
  branchCount: number;
  totalSplitters: number;
  batteryLog: number[];
  powerLog: number[];
  burnStateLog: number[][];
  preciseBatteryLog: number[];
  precisePowerLog: number[];
  poolPowerLog?: number[];
  preciseBurnStateLog: number[][];
}

interface BuildSolutionOutputParams {
  baseConfig: { totalPower: number; generators: number; belts: number };
  primaryFuel: Fuel;
  targetPower: number;
  inputInterval: number;
  inputSourceId: string;
  rateLimitPerMin?: number | null;
  isRateLimited?: boolean;
  excludeBelt: boolean;
  batteryCapacity: number;
  baseFuelPerSec: number;
  solution: OscillatingSolutionInput | null;
  oscillatingFuelPerSec: number;
  baseDetails?: BasePowerDetails;
  fuelBOM?: UnifiedFuelBOMItem[];
}

function buildUnifiedBOM(
  baseDetails: BasePowerDetails,
  oscFuel: Fuel | null,
  oscRatePerSec: number,
  primaryFuel: Fuel,
  secondaryFuel: Fuel | null | undefined,
  fuelOverrides?: Record<string, { power?: number; burnTime?: number }>,
  /** 震荡侧平均功率 (W)，用于估算「若满载供同样功率」所需台数 */
  oscAvgPower: number = 0,
  /** 可选：按分支拆分震荡消耗（混合燃料） */
  oscBranches?: Array<{
    fuelId?: string;
    power?: number;
    branchInterval?: number;
    localDenominator?: number;
    denominator?: number;
  }> | null,
  /** 母带间隔，用于 branchInterval fallback */
  inputIntervalForBom: number = 2,
  /** 自定义震荡热能池：按燃料汇总的满速带与余量震荡 */
  poolStats?: Map<
    string,
    {
      bandCount: number;
      bandWatt: number;
      oscRatePerMin: number;
      oscWatt: number;
    }
  >,
): UnifiedFuelBOMItem[] {
  const fuelIdSet = new Set<string>();
  fuelIdSet.add(primaryFuel.id);
  if (secondaryFuel && secondaryFuel.id !== "none") {
    fuelIdSet.add(secondaryFuel.id);
  }
  for (const line of baseDetails.manualLines) {
    fuelIdSet.add(line.fuel.id);
  }
  if (oscFuel) fuelIdSet.add(oscFuel.id);
  if (oscBranches) {
    for (const b of oscBranches) {
      if (b.fuelId) fuelIdSet.add(b.fuelId);
    }
  }
  if (poolStats) {
    for (const fuelId of poolStats.keys()) fuelIdSet.add(fuelId);
  }

  // 按燃料聚合震荡速率与功率
  const oscRateByFuel = new Map<string, number>();
  const oscPowerByFuel = new Map<string, number>();
  if (oscBranches && oscBranches.length > 0) {
    for (const branch of oscBranches) {
      const fid = branch.fuelId || oscFuel?.id;
      if (!fid) continue;
      let bi = branch.branchInterval;
      if (!(bi != null && Number.isFinite(bi) && bi > 0)) {
        const d = branch.localDenominator ?? branch.denominator ?? 1;
        bi = inputIntervalForBom * d;
      }
      if (bi === Infinity || bi <= 0 || !Number.isFinite(bi)) continue;
      const ratePerSec = 1 / bi;
      oscRateByFuel.set(fid, (oscRateByFuel.get(fid) || 0) + ratePerSec);
      oscPowerByFuel.set(
        fid,
        (oscPowerByFuel.get(fid) || 0) + (branch.power ?? 0),
      );
    }
  } else if (oscFuel && oscRatePerSec > 0) {
    oscRateByFuel.set(oscFuel.id, oscRatePerSec);
    oscPowerByFuel.set(oscFuel.id, oscAvgPower > 0 ? oscAvgPower : 0);
  }

  const bomList: UnifiedFuelBOMItem[] = [];

  for (const fuelId of fuelIdSet) {
    const fuel = resolveFuel(fuelId, fuelOverrides);
    if (!fuel || !fuel.burnTime || fuel.burnTime <= 0) continue;

    let baseCount = 0;
    for (const line of baseDetails.manualLines) {
      if (line.fuel.id === fuelId) baseCount += line.count;
    }
    if (baseDetails.autoBaseFuel?.id === fuelId) {
      baseCount += baseDetails.autoBaseCount;
    }

    const fullLoadRatePerMin = 60 / fuel.burnTime;
    const baseRatePerMin = baseCount * fullLoadRatePerMin;

    let oscRatePerMin = 0;
    let oscGenCount = 0;
    const fuelOscRateSec = oscRateByFuel.get(fuelId) || 0;
    const fuelOscPower = oscPowerByFuel.get(fuelId) || 0;
    if (fuelOscRateSec > 0) {
      oscRatePerMin = fuelOscRateSec * 60;
      // 与旧 FuelConsumptionTable 一致：按震荡功率估算满载台数（ceil），
      // 不可用 round(rate*burnTime)——低速震荡会变成 0，导致「每天节省」恒为 0。
      const powerForGens =
        fuelOscPower > 0 && Number.isFinite(fuelOscPower)
          ? fuelOscPower
          : fuelOscRateSec * fuel.burnTime * fuel.power;
      if (powerForGens > 0 && fuel.power > 0) {
        oscGenCount = Math.max(1, Math.ceil(powerForGens / fuel.power));
      }
    }

    // 自定义震荡热能池：满速带按满载计入产能（不省料），余量震荡按震荡计入
    const pool = poolStats?.get(fuelId);
    const poolBandCount = pool?.bandCount ?? 0;
    const poolOscRatePerMin = pool?.oscRatePerMin ?? 0;
    let poolOscGenCount = 0;
    if (poolOscRatePerMin > 0 && fuel.power > 0) {
      const poolOscPower = pool?.oscWatt ?? 0;
      poolOscGenCount = Math.max(
        1,
        Math.ceil(
          (poolOscPower > 0 ? poolOscPower : poolOscRatePerMin * fuel.power) /
            fuel.power,
        ),
      );
    }

    const totalRatePerMin =
      baseRatePerMin +
      oscRatePerMin +
      poolBandCount * fullLoadRatePerMin +
      poolOscRatePerMin;
    const totalRatePerHour = totalRatePerMin * 60;
    const totalRatePerDay = totalRatePerMin * 1440;

    // 对照：常驻满载 + 震荡若改为同台数满载供料
    const maxCapacityRatePerMin =
      (baseCount + oscGenCount + poolBandCount + poolOscGenCount) *
      fullLoadRatePerMin;
    const savedRatePerMin = Math.max(
      0,
      maxCapacityRatePerMin - totalRatePerMin,
    );
    const savedRatePerDay = savedRatePerMin * 1440;
    const savedPercent =
      maxCapacityRatePerMin > 0
        ? (savedRatePerMin / maxCapacityRatePerMin) * 100
        : 0;

    if (
      baseCount === 0 &&
      oscRatePerMin <= 0 &&
      poolBandCount === 0 &&
      poolOscRatePerMin <= 0
    ) {
      continue;
    }

    bomList.push({
      fuelId: fuel.id,
      fuelName: fuel.name,
      basePoolCount: baseCount,
      baseRatePerMin,
      poolBandCount,
      poolOscRatePerMin,
      oscGeneratorCount: oscGenCount,
      oscRatePerMin,
      totalRatePerMin,
      totalRatePerHour,
      totalRatePerDay,
      savedRatePerDay,
      savedPercent,
    });
  }

  return bomList;
}

function buildSolutionOutput({
  baseConfig,
  primaryFuel,
  targetPower,
  inputInterval,
  inputSourceId,
  rateLimitPerMin = null,
  isRateLimited = false,
  excludeBelt,
  batteryCapacity,
  baseFuelPerSec,
  solution,
  oscillatingFuelPerSec,
  baseDetails,
  fuelBOM,
}: BuildSolutionOutputParams): SolutionResult {
  if (!solution) {
    return {
      baseConfig,
      baseFuel: primaryFuel,
      oscillating: null,
      oscillatingFuel: null,
      fuel: primaryFuel,
      isPrimary: true,
      inputInterval,
      inputSourceId,
      rateLimitPerMin,
      isRateLimited,
      excludeBelt: excludeBelt,
      avgPower: baseConfig.totalPower,
      waste: baseConfig.totalPower - targetPower,
      variance: 0,
      period: 0,
      minBattery: batteryCapacity,
      minBatteryPercent: 100,
      branchCount: 0,
      totalSplitters: 0,
      batteryLog: [batteryCapacity, batteryCapacity],
      powerLog: [baseConfig.totalPower, baseConfig.totalPower],
      burnStateLog: [],
      preciseBatteryLog: [batteryCapacity, batteryCapacity],
      precisePowerLog: [baseConfig.totalPower, baseConfig.totalPower],
      preciseBurnStateLog: [],
      fuelConsumption: {
        base: {
          fuel: primaryFuel,
          perSecond: baseFuelPerSec,
          perMinute: baseFuelPerSec * 60,
          perHour: baseFuelPerSec * 3600,
          perDay: baseFuelPerSec * 86400,
        },
        oscillating: {
          fuel: null,
          perSecond: 0,
          perMinute: 0,
          perHour: 0,
          perDay: 0,
        },
      },
      baseDetails,
      fuelBOM,
    };
  }

  const oscillating: OscillatingBranch[] = solution.branches.map((b) => ({
    denominator: b.denominator,
    phaseOffsetCells: b.phaseOffsetCells ?? 0,
    power: b.power ?? 0,
    blueprint: b.blueprint,
    limiterSpeed: b.limiterSpeed ?? null,
    requiresLimiter: Boolean(b.requiresLimiter),
    localDenominator: b.localDenominator,
    branchInterval: b.branchInterval,
    splitterCount: b.splitterCount,
    description: b.description,
    fuelId: b.fuelId ?? b.fuel?.id ?? solution.fuel.id,
  }));
  return {
    baseConfig,
    baseFuel: primaryFuel,
    oscillating,
    oscillatingFuel: solution.fuel,
    fuel: solution.fuel,
    isPrimary: solution.isPrimary,
    isMixed: Boolean(solution.isMixed),
    inputInterval,
    inputSourceId,
    rateLimitPerMin,
    isRateLimited,
    excludeBelt: excludeBelt,
    avgPower: solution.avgPower,
    waste: solution.waste,
    variance: solution.variance,
    period: solution.period,
    minBattery: solution.minBattery,
    minBatteryPercent: solution.minBatteryPercent,
    branchCount: solution.branchCount,
    totalSplitters: solution.totalSplitters,
    batteryLog: solution.batteryLog,
    powerLog: solution.powerLog,
    burnStateLog: solution.burnStateLog,
    preciseBatteryLog: solution.preciseBatteryLog,
    precisePowerLog: solution.precisePowerLog,
    poolPowerLog: solution.poolPowerLog,
    preciseBurnStateLog: solution.preciseBurnStateLog,
    fuelConsumption: {
      base: {
        fuel: primaryFuel,
        perSecond: baseFuelPerSec,
        perMinute: baseFuelPerSec * 60,
        perHour: baseFuelPerSec * 3600,
        perDay: baseFuelPerSec * 86400,
      },
      oscillating: {
        fuel: solution.fuel,
        perSecond: oscillatingFuelPerSec,
        perMinute: oscillatingFuelPerSec * 60,
        perHour: oscillatingFuelPerSec * 3600,
        perDay: oscillatingFuelPerSec * 86400,
      },
    },
    baseDetails,
    fuelBOM,
  };
}

function normalizePhaseOffsetCells(value: unknown): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return 0;
  }
  const rounded = Math.round(numeric);
  return Math.min(
    PARAM_LIMITS.MAX_PHASE_OFFSET_CELLS,
    Math.max(PARAM_LIMITS.MIN_PHASE_OFFSET_CELLS, rounded),
  );
}

interface SimulationBranch {
  requiresLimiter?: boolean;
  limiterSpeed?: number | null;
  denominator: number;
  phaseOffsetCells?: number;
  branchInterval?: number;
  localDenominator?: number;
  baseInterval?: number;
  fuel?: Fuel;
}

interface SimulatorParams {
  poolBranches?: SimulationBranch[];
  poolBasePower?: number;
  targetPower: number;
  minBatteryPercent: number;
  batteryCapacity: number;
  inputInterval: number;
}

interface SimulateCycleSuccess {
  success: true;
  period: number;
  avgPower: number;
  waste: number;
  variance: number;
  minBattery: number;
  minBatteryPercent: number;
  batteryLog: number[];
  powerLog: number[];
  burnStateLog: number[][];
  preciseBatteryLog: number[];
  precisePowerLog: number[];
  poolPowerLog?: number[];
  preciseBurnStateLog: number[][];
}

interface SimulateCycleFailure {
  success: false;
  reason:
    | "period_too_long"
    | "battery_depleted_preheat"
    | "battery_below_min"
    | "pool_buffer_overflow";
  minBattery?: number;
}

type SimulateCycleResult = SimulateCycleSuccess | SimulateCycleFailure;

class PowerCycleSimulator {
  poolBranches: SimulationBranch[];
  poolBasePower: number;
  targetPower: number;
  minBatteryPercent: number;
  batteryCapacity: number;
  inputInterval: number;

  constructor({
    targetPower,
    minBatteryPercent,
    batteryCapacity,
    inputInterval,
    poolBranches = [],
    poolBasePower = 0,
  }: SimulatorParams) {
    this.poolBranches = poolBranches;
    this.poolBasePower = poolBasePower;
    this.targetPower = targetPower;
    this.minBatteryPercent = minBatteryPercent;
    this.batteryCapacity = batteryCapacity;
    this.inputInterval = inputInterval;
  }

  _gcd(a: number, b: number): number {
    return b === 0 ? a : this._gcd(b, a % b);
  }

  _lcm(a: number, b: number): number {
    if (a === 0 || b === 0) {
      return 0;
    }
    if (!Number.isFinite(a) || !Number.isFinite(b) || a < 0 || b < 0) {
      return Number.POSITIVE_INFINITY;
    }
    const g = this._gcd(a, b);
    // Avoid intermediate overflow: (a/g)*b may exceed Number.MAX_SAFE_INTEGER
    const ag = a / g;
    if (b !== 0 && ag > Number.MAX_SAFE_INTEGER / b) {
      return Number.POSITIVE_INFINITY;
    }
    const result = Math.abs(ag) * b;
    if (!Number.isFinite(result)) {
      return Number.POSITIVE_INFINITY;
    }
    return result;
  }

  _getCyclePeriodFromIntervals(
    intervals: number[],
    maxPeriod: number = MAX_SIMULATION_DURATION,
  ): number {
    if (intervals.length === 0) {
      return this.inputInterval;
    }
    // Find a common rational unit, including 10/3-second limiter intervals.
    let scale = 1;
    while (
      scale <= 1000 &&
      intervals.some(
        (iv) => Math.abs(iv * scale - Math.round(iv * scale)) > 1e-6,
      )
    )
      scale += 1;
    if (scale > 1000) return Infinity;
    let period = 1;
    for (const interval of intervals) {
      if (!Number.isFinite(interval) || interval <= 0) return Infinity;
      period = this._lcm(period, Math.round(interval * scale));
      if (period / scale > maxPeriod) return Infinity;
    }
    return period / scale;
  }

  _resolveBranchInterval(branch: {
    denominator: number;
    branchInterval?: number;
    localDenominator?: number;
    baseInterval?: number;
  }): number {
    if (
      branch.branchInterval != null &&
      Number.isFinite(branch.branchInterval) &&
      branch.branchInterval > 0
    ) {
      return branch.branchInterval;
    }
    if (
      branch.baseInterval != null &&
      branch.localDenominator != null &&
      Number.isFinite(branch.baseInterval) &&
      branch.baseInterval > 0
    ) {
      return branch.baseInterval * branch.localDenominator;
    }
    return this.inputInterval * branch.denominator;
  }

  simulateCycle(
    baseConfig: { totalPower: number },
    oscillatingBranches: SimulationBranch[],
    fuel: Fuel,
  ): SimulateCycleResult {
    const branches = [...oscillatingBranches, ...this.poolBranches];
    const systemCount = oscillatingBranches.length;
    const constantPower = baseConfig.totalPower + this.poolBasePower;
    const branchFuels = branches.map((b) => b.fuel ?? fuel);
    const intervals = branches.map((b, i) =>
      Math.max(this._resolveBranchInterval(b), branchFuels[i].burnTime),
    );
    if (
      intervals.some(
        (iv) => !Number.isFinite(iv) || iv <= 0 || iv > MAX_BRANCH_INTERVAL,
      )
    ) {
      return { success: false, reason: "period_too_long" };
    }
    if (branches.length === 0) {
      if (constantPower < this.targetPower)
        return { success: false, reason: "battery_below_min" };
      return {
        success: true,
        period: 0,
        avgPower: constantPower,
        waste: constantPower - this.targetPower,
        variance: 0,
        minBattery: this.batteryCapacity,
        minBatteryPercent: 100,
        batteryLog: [this.batteryCapacity, this.batteryCapacity],
        powerLog: [constantPower, constantPower],
        burnStateLog: [],
        preciseBatteryLog: [this.batteryCapacity, this.batteryCapacity],
        precisePowerLog: [constantPower, constantPower],
        preciseBurnStateLog: [],
        poolPowerLog: [this.poolBasePower, this.poolBasePower],
      };
    }
    const limiterPaths = branches.map((b) =>
      b.requiresLimiter && b.limiterSpeed
        ? splitPathOfDenominator(b.localDenominator ?? 0)
        : null,
    );
    const periods = branches.map((b, i) => {
      const path = limiterPaths[i];
      return path
        ? branchGatePeriodSlots((b.limiterSpeed ?? 0) / 6, path) *
            CONSTANTS.BELT_INTERVAL
        : intervals[i];
    });
    const maxPeriod =
      this.poolBranches.length > 0 ? 7200 : MAX_SIMULATION_DURATION;
    const period = this._getCyclePeriodFromIntervals(periods, maxPeriod);
    if (!Number.isFinite(period) || period <= 0 || period > maxPeriod) {
      return { success: false, reason: "period_too_long" };
    }
    const phases = branches.map(
      (b) =>
        normalizePhaseOffsetCells(b.phaseOffsetCells) * CONSTANTS.BELT_INTERVAL,
    );
    const warmup = Math.max(
      period * WARMUP_CYCLES,
      Math.max(...phases) + period,
    );
    const duration = warmup + period;
    if (
      duration >
      (this.poolBranches.length > 0
        ? 3 * maxPeriod + 600
        : MAX_TIMELINE_SAMPLES)
    )
      return { success: false, reason: "period_too_long" };

    // Integrate at every burn boundary so fractional intervals preserve energy
    // and battery minima between the evenly spaced chart samples are checked.
    const events: Array<{
      time: number;
      branch?: number;
      state?: number;
      sample?: number;
    }> = [{ time: 0 }, { time: warmup }, { time: duration }];
    for (let i = 0; i < branches.length; i += 1) {
      const branch = branches[i];
      const path = limiterPaths[i];
      const arrivals = path
        ? branchArrivalTimes(
            (branch.limiterSpeed ?? 0) / 6,
            path,
            0,
            duration - phases[i] + 1e-7,
          ).map((t) => t + phases[i])
        : Array.from(
            { length: Math.floor((duration - phases[i]) / intervals[i]) + 1 },
            (_, j) => phases[i] + j * intervals[i],
          );
      let lastEnd = 0;
      let started = 0;
      const starts: number[] = [];
      for (const arrival of arrivals) {
        const begin = Math.max(arrival, lastEnd);
        const end = begin + branchFuels[i].burnTime;
        starts.push(begin);
        while (started < starts.length && starts[started] <= arrival + 1e-8)
          started += 1;
        if (starts.length - started > POOL_INPUT_BUFFER)
          return { success: false, reason: "pool_buffer_overflow" };
        lastEnd = end;
        if (begin <= duration)
          events.push({
            time: Math.round(begin * 1e9) / 1e9,
            branch: i,
            state: 1,
          });
        if (end <= duration)
          events.push({
            time: Math.round(end * 1e9) / 1e9,
            branch: i,
            state: 0,
          });
      }
    }
    const sampleCount = Math.min(1200, Math.ceil(period));
    for (let i = 0; i <= sampleCount; i += 1) {
      events.push({
        time: Math.round((warmup + (period * i) / sampleCount) * 1e9) / 1e9,
        sample: i,
      });
    }
    events.sort((a, b) => a.time - b.time);
    const states = branches.map(() => 0);
    const batteryLog: number[] = [];
    const powerLog: number[] = [];
    const poolPowerLog: number[] = [];
    const burnStateLog = oscillatingBranches.map(() => [] as number[]);
    let battery = this.batteryCapacity;
    let minBattery = battery;
    let supply = constantPower;
    let poolSupply = this.poolBasePower;
    let previousTime = 0;
    let squaredPower = 0;
    let index = 0;
    while (index < events.length) {
      const time = events[index].time;
      const elapsed = time - previousTime;
      battery = Math.min(
        this.batteryCapacity,
        battery + (supply - this.targetPower) * elapsed,
      );
      if (battery < -1e-6)
        return { success: false, reason: "battery_depleted_preheat" };
      if (previousTime >= warmup - 1e-8) {
        squaredPower += supply * supply * elapsed;
      }
      if (time >= warmup - 1e-8) {
        minBattery = Math.min(minBattery, battery);
        if (
          battery <
          (this.batteryCapacity * this.minBatteryPercent) / 100 - 1e-6
        ) {
          return { success: false, reason: "battery_below_min", minBattery };
        }
      }
      let sample: number | undefined;
      while (
        index < events.length &&
        Math.abs(events[index].time - time) < 1e-8
      ) {
        const event = events[index++];
        if (event.branch !== undefined) states[event.branch] = event.state ?? 0;
        if (event.sample !== undefined) sample = event.sample;
      }
      supply = constantPower;
      poolSupply = this.poolBasePower;
      for (let i = 0; i < states.length; i += 1) {
        const power = states[i] * branchFuels[i].power;
        supply += power;
        if (i >= systemCount) poolSupply += power;
      }
      if (sample !== undefined) {
        batteryLog.push(battery);
        powerLog.push(supply);
        poolPowerLog.push(poolSupply);
        for (let i = 0; i < systemCount; i += 1)
          burnStateLog[i].push(states[i]);
      }
      previousTime = time;
    }
    const avgPower =
      constantPower +
      branches.reduce(
        (sum, _, i) =>
          sum + (branchFuels[i].power * branchFuels[i].burnTime) / intervals[i],
        0,
      );
    return {
      success: true,
      period,
      avgPower,
      waste: avgPower - this.targetPower,
      variance: Math.max(0, squaredPower / period - avgPower * avgPower),
      minBattery,
      minBatteryPercent: (minBattery / this.batteryCapacity) * 100,
      batteryLog,
      powerLog,
      burnStateLog,
      poolPowerLog,
      preciseBatteryLog: batteryLog,
      precisePowerLog: powerLog,
      preciseBurnStateLog: burnStateLog,
    };
  }
}

/**
 * 工厂设计器 - 计算最优发电方案
 */
export class FactoryDesigner {
  targetPower: number;
  minBatteryPercent: number;
  maxWaste: number;
  primaryFuel: Fuel;
  secondaryFuel: Fuel | null;
  inputSource: {
    id: string;
    interval: number;
    speed?: number;
    [key: string]: unknown;
  };
  inputInterval: number;
  rateLimitPerMin: number | null;
  isRateLimited: boolean;
  batteryCapacity: number;
  maxBranches: number;
  branchPhaseOffsets: number[];
  excludeBelt: boolean;
  /**
   * 排除物品准入口限速器。
   * false（默认）= 启用限速求解；true = 忽略限速/满速普通算法。
   */
  excludeItemGateLimiter: boolean;
  /** 手动常驻行（本地 state，不进 URL） */
  manualBaseLines: ManualBaseLine[];
  /**
   * 自动规划常驻：
   * undefined + 无 manual → 旧 floor；true → 补齐；false → 不补齐
   */
  autoPlanBasePools: boolean | undefined;
  /** undefined=legacy 不混合；auto/primaryOnly/secondaryOnly/mixed */
  multiFuelMode: CalcParams["multiFuelMode"];
  /** 建设地区：影响准入口限速与燃料兼容性 */
  factoryRegion: FactoryRegion;
  fuelOverrides?: Record<string, { power?: number; burnTime?: number }>;
  /** 自定义震荡热能池折算出的恒定功率（W），会从目标功率里扣掉 */
  poolPower: number;
  /** 自定义震荡热能池占用的设备容量 */
  poolDeviceCost: number;
  /** 扣掉池占用后，留给系统震荡分支的设备预算 */
  deviceBudget: number;
  poolBranches: SimulationBranch[];
  poolBasePower: number;
  poolsFeasible: boolean;
  /** 自定义震荡热能池：按燃料汇总（满速带 / 余量震荡），供燃料 BOM 计算 */
  poolFuelStats: Map<
    string,
    {
      bandCount: number;
      bandWatt: number;
      oscRatePerMin: number;
      oscWatt: number;
    }
  >;
  validDenominators: number[];
  simulator: PowerCycleSimulator;

  constructor(params: FactoryDesignerParams) {
    this.targetPower = params.targetPower;
    // v1.11.1: internal wide-window search; ignore tight UI/share values.
    this.minBatteryPercent = MIN_BATTERY_CUTOFF;
    const requestedWaste = Number(params.maxWaste);
    this.maxWaste = Number.isFinite(requestedWaste)
      ? Math.max(SEARCH_MAX_WASTE, requestedWaste)
      : SEARCH_MAX_WASTE;
    const resolvedPrimary = resolveFuel(
      params.primaryFuelId,
      params.fuelOverrides,
    );
    if (!resolvedPrimary) {
      throw new Error(`Unknown primary fuel: ${params.primaryFuelId}`);
    }
    this.primaryFuel = resolvedPrimary;

    const resolvedSecondary =
      params.secondaryFuelId !== "none"
        ? resolveFuel(params.secondaryFuelId, params.fuelOverrides)
        : null;
    if (params.secondaryFuelId !== "none" && !resolvedSecondary) {
      throw new Error(`Unknown secondary fuel: ${params.secondaryFuelId}`);
    }
    this.secondaryFuel = resolvedSecondary ?? null;

    const inputSourceId = params.inputSourceId || DEFAULT_INPUT_SOURCE_ID;
    const baseSource =
      INPUT_SOURCES[inputSourceId] || INPUT_SOURCES[DEFAULT_INPUT_SOURCE_ID];
    // 全局母带始终为输入源满速；准入口限速由震荡分支自动决策
    const effective = getEffectiveInput(inputSourceId, null);
    this.inputSource = {
      ...baseSource,
      id: inputSourceId,
      speed: effective.speed,
      interval: effective.interval,
    };
    this.inputInterval = effective.interval;
    this.rateLimitPerMin = null;
    this.isRateLimited = false;
    this.batteryCapacity = CONSTANTS.BATTERY_CAPACITY;
    this.maxBranches = PARAM_LIMITS.MAX_BRANCHES;
    this.branchPhaseOffsets = Array.from(
      { length: this.maxBranches },
      (_, index) => {
        const key = `phaseOffsetBranch${index + 1}` as keyof CalcParams;
        const val = params[key];
        const num = Number(val);
        return normalizePhaseOffsetCells(Number.isFinite(num) ? num : 0);
      },
    );
    this.excludeBelt = Boolean(params.excludeBelt ?? true);
    // false/缺省=启用限速求解；true=排除限速（满速）
    this.excludeItemGateLimiter = Boolean(params.excludeItemGateLimiter);
    this.manualBaseLines = Array.isArray(params.manualBaseLines)
      ? params.manualBaseLines.filter(
          (l) =>
            l &&
            typeof l.fuelId === "string" &&
            Number.isFinite(l.count) &&
            l.count > 0,
        )
      : [];
    // null/undefined → 缺省（旧 floor）；仅显式 true/false 生效
    this.autoPlanBasePools =
      params.autoPlanBasePools === undefined ||
      params.autoPlanBasePools === null
        ? undefined
        : Boolean(params.autoPlanBasePools);
    this.multiFuelMode = params.multiFuelMode;
    this.factoryRegion = normalizeFactoryRegion(params.factoryRegion);
    this.fuelOverrides = params.fuelOverrides;
    // 自定义震荡热能池：投料量上限 → 满速带 + 余量震荡，功率从目标缺口里扣除
    this.poolPower = 0;
    this.poolDeviceCost = 0;
    this.poolBranches = [];
    this.poolBasePower = 0;
    this.poolsFeasible = true;
    this.poolFuelStats = new Map();
    for (const poolCfg of params.oscPools ?? []) {
      if (!poolCfg || poolCfg.enabled === false) continue;
      if (!poolCfg.fuelId || poolCfg.fuelId === "none") continue;
      const poolFuel = resolveFuel(poolCfg.fuelId, params.fuelOverrides);
      if (!poolFuel) continue;
      const perMin = Number(poolCfg.maxPerMin) || 0;
      if (!(perMin > 0)) continue;
      const rated = poolPowerForRate(poolFuel, perMin, {
        deviceLimit: normalizeDeviceLimit(poolCfg.deviceLimit),
      });
      this.poolsFeasible &&= rated.feasible;
      this.poolPower += rated.watt;
      this.poolBasePower += rated.bands.watt;
      this.poolDeviceCost += rated.deviceCost;
      if (rated.remainderDenominator !== null) {
        this.poolBranches.push({
          denominator: rated.remainderDenominator,
          branchInterval: CONSTANTS.BELT_INTERVAL * rated.remainderDenominator,
          fuel: poolFuel,
        });
      }
      const stat = this.poolFuelStats.get(poolFuel.id) ?? {
        bandCount: 0,
        bandWatt: 0,
        oscRatePerMin: 0,
        oscWatt: 0,
      };
      stat.bandCount += rated.bands.generators;
      stat.bandWatt += rated.bands.watt;
      stat.oscRatePerMin += rated.remainderPerMin;
      stat.oscWatt += rated.remainderWatt;
      this.poolFuelStats.set(poolFuel.id, stat);
    }
    this.poolsFeasible &&= this.poolDeviceCost <= DEFAULT_DEVICE_LIMIT;
    this.deviceBudget = Math.max(0, DEFAULT_DEVICE_LIMIT - this.poolDeviceCost);
    this.targetPower = params.targetPower - this.poolPower;
    this.validDenominators = generateValidDenominators();
    this.simulator = new PowerCycleSimulator({
      targetPower: params.targetPower,
      poolBranches: this.poolBranches,
      poolBasePower: this.poolBasePower,
      minBatteryPercent: this.minBatteryPercent,
      batteryCapacity: this.batteryCapacity,
      inputInterval: Number.isFinite(this.inputInterval)
        ? this.inputInterval
        : 0,
    });
  }

  /** 限速为 0（inputInterval === Infinity）时的安全判断 */
  private _isZeroInputRate(): boolean {
    return (
      this.inputInterval === Infinity ||
      this.inputInterval <= 0 ||
      !Number.isFinite(this.inputInterval)
    );
  }

  _getDirectBaseConfigs(): Array<{
    generators: number;
    totalPower: number;
    belts: number;
  }> {
    // 限速 0：仅可能返回基地 200W 方案
    if (this._isZeroInputRate()) {
      const waste = CONSTANTS.BASE_POWER - this.targetPower;
      if (waste >= 0 && waste <= this.maxWaste) {
        return [{ generators: 0, totalPower: CONSTANTS.BASE_POWER, belts: 0 }];
      }
      return [];
    }

    const inputSpeed = getBeltThroughput(this.inputInterval);
    const gensPerBelt = inputSpeed * this.primaryFuel.burnTime;
    // Covering count always emitted so the 1-port kW cell can show a pure-base
    // hard-top (e.g. 7665W → 3×3200W+200W=9800W, waste 2135W > SEARCH_MAX_WASTE).
    const coveringGenerators = Math.max(
      0,
      Math.ceil(
        (this.targetPower - CONSTANTS.BASE_POWER) / this.primaryFuel.power,
      ),
    );
    const windowMaxGenerators = Math.max(
      0,
      Math.floor(
        (this.targetPower + this.maxWaste - CONSTANTS.BASE_POWER) /
          this.primaryFuel.power,
      ),
    );
    const maxGenerators = Math.max(coveringGenerators, windowMaxGenerators);
    const minGenerators = coveringGenerators;

    const configs: Array<{
      generators: number;
      totalPower: number;
      belts: number;
    }> = [];
    for (
      let generators = minGenerators;
      generators <= maxGenerators;
      generators += 1
    ) {
      const totalPower =
        CONSTANTS.BASE_POWER + generators * this.primaryFuel.power;
      const waste = totalPower - this.targetPower;
      if (waste < 0) {
        continue;
      }
      const isCoveringHardTop = generators === coveringGenerators;
      if (waste > this.maxWaste && !isCoveringHardTop) {
        continue;
      }
      configs.push({
        generators,
        totalPower,
        belts: gensPerBelt > 0 ? Math.ceil(generators / gensPerBelt) : 0,
      });
    }
    return configs;
  }

  calculateBasePower(): {
    generators: number;
    totalPower: number;
    belts: number;
    baseDetails: BasePowerDetails;
    baseFuelPerSec: number;
  } {
    const corePower = CONSTANTS.BASE_POWER;

    if (this._isZeroInputRate()) {
      const baseDetails: BasePowerDetails = {
        corePower,
        manualLines: [],
        autoBaseCount: 0,
        autoBaseFuel: undefined,
        totalBasePower: corePower,
      };
      return {
        generators: 0,
        totalPower: corePower,
        belts: 0,
        baseDetails,
        baseFuelPerSec: 0,
      };
    }

    const inputSpeed = getBeltThroughput(this.inputInterval);

    const manualLines: BasePowerDetails["manualLines"] = [];
    let manualPower = 0;
    let manualGenerators = 0;
    let manualFuelPerSec = 0;
    const generatorsByFuelId = new Map();

    for (const line of this.manualBaseLines) {
      const fuel = resolveFuel(line.fuelId, this.fuelOverrides);
      if (!fuel || !Number.isFinite(fuel.power) || fuel.power <= 0) continue;
      const count = Math.max(0, Math.floor(line.count));
      if (count <= 0) continue;
      const power = count * fuel.power;
      manualLines.push({ fuel, count, power });
      manualPower += power;
      manualGenerators += count;
      generatorsByFuelId.set(
        fuel.id,
        (generatorsByFuelId.get(fuel.id) || 0) + count,
      );
      if (fuel.burnTime > 0) {
        manualFuelPerSec += count / fuel.burnTime;
      }
    }

    const hasManual = manualLines.length > 0;
    const isLegacyDefault = !hasManual && this.autoPlanBasePools === undefined;
    const enableAuto = this.autoPlanBasePools === true || isLegacyDefault;

    let autoBaseCount = 0;
    let autoBaseFuel: Fuel | undefined;
    let autoPower = 0;
    let autoFuelPerSec = 0;

    const remainingForAuto = this.targetPower - corePower - manualPower;
    if (enableAuto && remainingForAuto > 0 && this.primaryFuel.power > 0) {
      autoBaseCount = Math.floor(remainingForAuto / this.primaryFuel.power);
      if (autoBaseCount > 0) {
        autoBaseFuel = this.primaryFuel;
        autoPower = autoBaseCount * this.primaryFuel.power;
        if (this.primaryFuel.burnTime > 0) {
          autoFuelPerSec = autoBaseCount / this.primaryFuel.burnTime;
        }
        generatorsByFuelId.set(
          this.primaryFuel.id,
          (generatorsByFuelId.get(this.primaryFuel.id) || 0) + autoBaseCount,
        );
      }
    }

    const totalPower = corePower + manualPower + autoPower;
    const generators = manualGenerators + autoBaseCount;

    let belts = 0;
    if (inputSpeed > 0) {
      for (const [fuelId, count] of generatorsByFuelId) {
        const fuel = resolveFuel(fuelId, this.fuelOverrides);
        if (!fuel || fuel.burnTime <= 0 || count <= 0) continue;
        const gensPerBelt = inputSpeed * fuel.burnTime;
        if (gensPerBelt > 0) {
          belts += Math.ceil(count / gensPerBelt);
        }
      }
    }

    const baseDetails: BasePowerDetails = {
      corePower,
      manualLines,
      autoBaseCount,
      autoBaseFuel,
      totalBasePower: totalPower,
    };

    return {
      generators,
      totalPower,
      belts,
      baseDetails,
      baseFuelPerSec: manualFuelPerSec + autoFuelPerSec,
    };
  }

  /**
   * Generate combinations with repetition (multiset) — intentional because
   * multiple branches can share the same denominator.
   */
  _getCombinationsWithRepetition(arr: number[], length: number): number[][] {
    if (length === 1) {
      return arr.map((x) => [x]);
    }

    const combinations: number[][] = [];
    arr.forEach((v, i) => {
      const subs = this._getCombinationsWithRepetition(
        arr.slice(i),
        length - 1,
      );
      subs.forEach((sub) => {
        combinations.push([v, ...sub]);
      });
    });
    return combinations;
  }

  calculateOscillatingPlans(
    fuel: Fuel,
    baseConfig: { totalPower: number },
    isPrimary: boolean,
  ): OscillatingSolutionInput[] {
    if (this._isZeroInputRate()) {
      return [];
    }
    const gap = this.targetPower - baseConfig.totalPower;
    if (gap <= 0) {
      return [];
    }

    const solutions: OscillatingSolutionInput[] = [];
    // true=忽略限速（满速）；false=枚举准入口限速
    // 地区规则：谷地不可对武陵电池使用准入口限速
    const effectiveExcludeLimiter =
      this.excludeItemGateLimiter ||
      !isFuelLimiterSupported(fuel.id, this.factoryRegion);
    const allBranchOptions: BranchLimiterPlan[] = buildBranchLimiterOptions(
      fuel,
      this.inputSource.id,
      this.validDenominators,
      effectiveExcludeLimiter,
    );
    // 剪枝：单支功率不超过 gap+容差；按硬件成本优先保留，避免组合爆炸
    const maxSinglePower = gap + this.maxWaste + 10;
    const pruned = allBranchOptions
      .filter(
        (o) =>
          o.power > 0 &&
          o.power <= maxSinglePower &&
          Number.isFinite(o.branchInterval) &&
          o.branchInterval > 0 &&
          o.branchInterval <= MAX_BRANCH_INTERVAL &&
          o.deviceCost <= this.deviceBudget,
      )
      .sort((a, b) => {
        if (a.deviceCost !== b.deviceCost) return a.deviceCost - b.deviceCost;
        if (a.hardwareCost !== b.hardwareCost)
          return a.hardwareCost - b.hardwareCost;
        return a.power - b.power;
      });
    const BRANCH_POOL_BY_R: Record<number, number> = {
      1: 48,
      2: 36,
      3: 20,
      4: 12,
    };
    if (pruned.length === 0) {
      return solutions;
    }

    for (let r = 1; r <= this.maxBranches; r += 1) {
      const poolSize = BRANCH_POOL_BY_R[r] ?? 12;
      const branchOptions =
        pruned.length > poolSize ? pruned.slice(0, poolSize) : pruned;
      const optionIndexList = branchOptions.map((_, i) => i);
      const combinations = this._getCombinationsWithRepetition(
        optionIndexList,
        r,
      );

      for (const comboIdx of combinations) {
        const combo = comboIdx.map((i) => branchOptions[i]);
        if (
          combo.reduce((sum, opt) => sum + opt.deviceCost, 0) >
          this.deviceBudget
        )
          continue;
        const theoryPower = combo.reduce((sum, opt) => sum + opt.power, 0);
        const theoryTotal = baseConfig.totalPower + theoryPower;
        const theoryWaste = theoryTotal - this.targetPower;
        if (theoryWaste < 0 || theoryWaste > this.maxWaste + 10) {
          continue;
        }
        const branchConfigs = combo.map((opt, i) => ({
          denominator: opt.denominator,
          localDenominator: opt.localDenominator,
          branchInterval: opt.branchInterval,
          phaseOffsetCells: this.branchPhaseOffsets[i] ?? 0,
          power: opt.power,
          limiterSpeed: opt.limiterSpeed,
          requiresLimiter: opt.requiresLimiter,
          splitterCount: opt.splitterCount,
          description: opt.description,
          fuelId: fuel.id,
          fuel,
          complexity: {
            total: opt.splitterCount.total,
            twoWay: opt.splitterCount.split2,
            threeWay: opt.splitterCount.split3,
          },
        }));

        const result = this.simulator.simulateCycle(
          baseConfig,
          branchConfigs,
          fuel,
        );

        if (
          result.success &&
          result.waste != null &&
          result.waste >= 0 &&
          result.waste <= this.maxWaste
        ) {
          const totalSplitters = combo.reduce(
            (sum, opt) => sum + opt.splitterCount.total,
            0,
          );

          solutions.push({
            fuel,
            isPrimary,
            isMixed: false,
            branches: branchConfigs.map((branchConfig) => ({
              denominator: branchConfig.denominator,
              phaseOffsetCells: branchConfig.phaseOffsetCells,
              power: branchConfig.power,
              limiterSpeed: branchConfig.limiterSpeed,
              requiresLimiter: branchConfig.requiresLimiter,
              localDenominator: branchConfig.localDenominator,
              branchInterval: branchConfig.branchInterval,
              splitterCount: branchConfig.splitterCount,
              description: branchConfig.description,
              fuelId: branchConfig.fuelId ?? fuel.id,
              fuel: branchConfig.fuel ?? fuel,
              complexity: branchConfig.complexity,
              blueprint: buildBranchBlueprint(
                branchConfig.complexity.threeWay,
                branchConfig.complexity.twoWay,
                this.excludeBelt,
              ),
            })),
            branchCount: combo.length,
            totalSplitters,
            period: result.period ?? 0,
            avgPower: result.avgPower ?? 0,
            waste: result.waste ?? 0,
            variance: result.variance ?? 0,
            minBattery: result.minBattery ?? 0,
            minBatteryPercent: result.minBatteryPercent ?? 0,
            batteryLog: result.batteryLog ?? [],
            powerLog: result.powerLog ?? [],
            burnStateLog: result.burnStateLog ?? [],
            preciseBatteryLog: result.preciseBatteryLog ?? [],
            precisePowerLog: result.precisePowerLog ?? [],
            poolPowerLog: result.poolPowerLog,
            preciseBurnStateLog: result.preciseBurnStateLog ?? [],
          });
        }
      }
    }

    return solutions;
  }

  /** 剪枝分支候选（复用 buildBranchLimiterOptions） */
  getPrunedBranchOptions(
    fuel: Fuel,
    gap: number,
    K: number,
  ): BranchLimiterPlan[] {
    const effectiveExcludeLimiter =
      this.excludeItemGateLimiter ||
      !isFuelLimiterSupported(fuel.id, this.factoryRegion);
    const allBranchOptions: BranchLimiterPlan[] = buildBranchLimiterOptions(
      fuel,
      this.inputSource.id,
      this.validDenominators,
      effectiveExcludeLimiter,
    );
    const maxSinglePower = gap + this.maxWaste + 10;
    const pruned = allBranchOptions
      .filter(
        (o) =>
          o.power > 0 &&
          o.power <= maxSinglePower &&
          Number.isFinite(o.branchInterval) &&
          o.branchInterval > 0 &&
          o.branchInterval <= MAX_BRANCH_INTERVAL &&
          o.deviceCost <= this.deviceBudget,
      )
      .sort((a, b) => {
        if (a.hardwareCost !== b.hardwareCost)
          return a.hardwareCost - b.hardwareCost;
        return a.power - b.power;
      });
    return pruned.length > K ? pruned.slice(0, K) : pruned;
  }

  private _optToBranchConfig(
    opt: BranchLimiterPlan,
    index: number,
    fuel: Fuel,
  ) {
    return {
      denominator: opt.denominator,
      localDenominator: opt.localDenominator,
      branchInterval: opt.branchInterval,
      phaseOffsetCells: this.branchPhaseOffsets[index] ?? 0,
      power: opt.power,
      limiterSpeed: opt.limiterSpeed,
      requiresLimiter: opt.requiresLimiter,
      splitterCount: opt.splitterCount,
      description: opt.description,
      fuelId: fuel.id,
      fuel,
      complexity: {
        total: opt.splitterCount.total,
        twoWay: opt.splitterCount.split2,
        threeWay: opt.splitterCount.split3,
      },
    };
  }

  buildMixedSolutionOutput(
    branchConfigs: Array<{
      denominator: number;
      phaseOffsetCells?: number;
      power?: number;
      limiterSpeed?: number | null;
      requiresLimiter?: boolean;
      localDenominator?: number;
      branchInterval?: number;
      splitterCount?: { split2: number; split3: number; total: number };
      description?: string;
      fuelId?: string;
      fuel?: Fuel;
      complexity?: { total: number; twoWay: number; threeWay: number };
    }>,
    result: SimulateCycleSuccess,
    primaryFuel: Fuel,
  ): OscillatingSolutionInput {
    const totalSplitters = branchConfigs.reduce(
      (sum, b) => sum + (b.splitterCount?.total ?? 0),
      0,
    );
    return {
      fuel: primaryFuel,
      isPrimary: true,
      isMixed: true,
      branches: branchConfigs.map((branchConfig) => ({
        denominator: branchConfig.denominator,
        phaseOffsetCells: branchConfig.phaseOffsetCells,
        power: branchConfig.power,
        limiterSpeed: branchConfig.limiterSpeed,
        requiresLimiter: branchConfig.requiresLimiter,
        localDenominator: branchConfig.localDenominator,
        branchInterval: branchConfig.branchInterval,
        splitterCount: branchConfig.splitterCount,
        description: branchConfig.description,
        fuelId: branchConfig.fuelId ?? branchConfig.fuel?.id ?? primaryFuel.id,
        fuel: branchConfig.fuel,
        complexity: branchConfig.complexity,
        blueprint: buildBranchBlueprint(
          branchConfig.complexity?.threeWay ?? 0,
          branchConfig.complexity?.twoWay ?? 0,
          this.excludeBelt,
        ),
      })),
      branchCount: branchConfigs.length,
      totalSplitters,
      period: result.period ?? 0,
      avgPower: result.avgPower ?? 0,
      waste: result.waste ?? 0,
      variance: result.variance ?? 0,
      minBattery: result.minBattery ?? 0,
      minBatteryPercent: result.minBatteryPercent ?? 0,
      batteryLog: result.batteryLog ?? [],
      powerLog: result.powerLog ?? [],
      burnStateLog: result.burnStateLog ?? [],
      preciseBatteryLog: result.preciseBatteryLog ?? [],
      precisePowerLog: result.precisePowerLog ?? [],
      poolPowerLog: result.poolPowerLog,
      preciseBurnStateLog: result.preciseBurnStateLog ?? [],
    };
  }

  calculateMixedOscillatingPlans(baseConfig: {
    totalPower: number;
  }): OscillatingSolutionInput[] {
    if (this._isZeroInputRate()) return [];
    if (!this.secondaryFuel) return [];
    const gap = this.targetPower - baseConfig.totalPower;
    if (gap <= 0) return [];

    const primary = this.primaryFuel;
    const secondary = this.secondaryFuel;
    const solutions: OscillatingSolutionInput[] = [];
    const MAX_SIM_CALLS = 300;
    let simCount = 0;

    const tryCombo = (opts: BranchLimiterPlan[], fuels: Fuel[]): boolean => {
      if (
        opts.reduce((sum, opt) => sum + opt.deviceCost, 0) > this.deviceBudget
      )
        return false;
      // returns true if simulation budget exhausted
      if (simCount >= MAX_SIM_CALLS) return true;
      const theoryPower = opts.reduce((sum, o) => sum + o.power, 0);
      const theoryWaste =
        baseConfig.totalPower + theoryPower - this.targetPower;
      if (theoryWaste < 0 || theoryWaste > this.maxWaste + 10) return false;

      const branchConfigs = opts.map((opt, i) =>
        this._optToBranchConfig(opt, i, fuels[i]),
      );
      simCount += 1;
      const result = this.simulator.simulateCycle(
        baseConfig,
        branchConfigs,
        primary, // fallback; per-branch fuel used inside
      );
      if (
        result.success &&
        result.waste != null &&
        result.waste >= 0 &&
        result.waste <= this.maxWaste
      ) {
        solutions.push(
          this.buildMixedSolutionOutput(branchConfigs, result, primary),
        );
      }
      return simCount >= MAX_SIM_CALLS;
    };

    // 2-branch: 1P + 1S，池 Top-24
    if (this.maxBranches >= 2) {
      const pOpts = this.getPrunedBranchOptions(primary, gap, 24);
      const sOpts = this.getPrunedBranchOptions(secondary, gap, 24);
      outer2: for (const po of pOpts) {
        for (const so of sOpts) {
          if (tryCombo([po, so], [primary, secondary])) break outer2;
        }
      }
    }

    // 3-branch: 2P+1S 与 1P+2S，池 Top-16，共享 sim 预算
    if (this.maxBranches >= 3 && simCount < MAX_SIM_CALLS) {
      const pOpts = this.getPrunedBranchOptions(primary, gap, 16);
      const sOpts = this.getPrunedBranchOptions(secondary, gap, 16);

      // 2P + 1S
      outer3a: for (let i = 0; i < pOpts.length; i += 1) {
        for (let j = i; j < pOpts.length; j += 1) {
          for (const so of sOpts) {
            if (
              tryCombo([pOpts[i], pOpts[j], so], [primary, primary, secondary])
            )
              break outer3a;
          }
        }
      }

      // 1P + 2S
      if (simCount < MAX_SIM_CALLS) {
        outer3b: for (const po of pOpts) {
          for (let i = 0; i < sOpts.length; i += 1) {
            for (let j = i; j < sOpts.length; j += 1) {
              if (
                tryCombo(
                  [po, sOpts[i], sOpts[j]],
                  [primary, secondary, secondary],
                )
              )
                break outer3b;
            }
          }
        }
      }
    }

    // 4-branch: 3P+1S / 2P+2S / 1P+3S，池 Top-12，共享 sim 预算
    if (this.maxBranches >= 4 && simCount < MAX_SIM_CALLS) {
      const pOpts = this.getPrunedBranchOptions(primary, gap, 12);
      const sOpts = this.getPrunedBranchOptions(secondary, gap, 12);

      // 3P + 1S
      outer4a: for (let i = 0; i < pOpts.length; i += 1) {
        for (let j = i; j < pOpts.length; j += 1) {
          for (let k = j; k < pOpts.length; k += 1) {
            for (const so of sOpts) {
              if (
                tryCombo(
                  [pOpts[i], pOpts[j], pOpts[k], so],
                  [primary, primary, primary, secondary],
                )
              )
                break outer4a;
            }
          }
        }
      }

      // 2P + 2S
      if (simCount < MAX_SIM_CALLS) {
        outer4b: for (let i = 0; i < pOpts.length; i += 1) {
          for (let j = i; j < pOpts.length; j += 1) {
            for (let a = 0; a < sOpts.length; a += 1) {
              for (let b = a; b < sOpts.length; b += 1) {
                if (
                  tryCombo(
                    [pOpts[i], pOpts[j], sOpts[a], sOpts[b]],
                    [primary, primary, secondary, secondary],
                  )
                )
                  break outer4b;
              }
            }
          }
        }
      }

      // 1P + 3S
      if (simCount < MAX_SIM_CALLS) {
        outer4c: for (const po of pOpts) {
          for (let i = 0; i < sOpts.length; i += 1) {
            for (let j = i; j < sOpts.length; j += 1) {
              for (let k = j; k < sOpts.length; k += 1) {
                if (
                  tryCombo(
                    [po, sOpts[i], sOpts[j], sOpts[k]],
                    [primary, secondary, secondary, secondary],
                  )
                )
                  break outer4c;
              }
            }
          }
        }
      }
    }

    return solutions;
  }

  _buildSolutionSignature(solution: OscillatingSolutionInput): string {
    const round = (value: number, digits: number): number => {
      const factor = 10 ** digits;
      return Math.round(value * factor) / factor;
    };

    const branchKey = (solution.branches || [])
      .map((b) => {
        const fid = b.fuelId ?? b.fuel?.id ?? solution.fuel.id;
        const d = b.denominator;
        const lim =
          b.limiterSpeed == null || !Number.isFinite(b.limiterSpeed)
            ? "n"
            : String(b.limiterSpeed);
        return `${fid}:${d}:${lim}`;
      })
      .join(",");

    return [
      solution.isMixed ? "mix" : "mono",
      branchKey,
      solution.branchCount,
      round(solution.avgPower, 1),
      round(solution.waste, 1),
      round(solution.variance, 2),
      round(solution.minBatteryPercent, 1),
    ].join("|");
  }

  private runOscillationPipelines(): SolutionResult[] {
    const layered = this.calculateBasePower();
    const baseConfig = {
      generators: layered.generators,
      totalPower: layered.totalPower,
      belts: layered.belts,
    };
    const layeredBaseDetails = layered.baseDetails;
    const layeredBaseFuelPerSec = layered.baseFuelPerSec;

    // 纯常驻直达方案：仍用旧 _getDirectBaseConfigs（主燃料满载枚举）。
    // 若用户启用了手动常驻分层，则不再混入旧式「仅主燃料」直达枚举，避免双重常驻语义冲突。
    const useLayeredOnly =
      this.manualBaseLines.length > 0 || this.autoPlanBasePools === false;

    const directBaseOutputs = useLayeredOnly
      ? (() => {
          const waste = baseConfig.totalPower - this.targetPower;
          if (waste < 0) return [] as SolutionResult[];
          const fuelBOM = buildUnifiedBOM(
            layeredBaseDetails,
            null,
            0,
            this.primaryFuel,
            this.secondaryFuel,
            this.fuelOverrides,
            0,
            null,
            this.inputInterval,
            this.poolFuelStats,
          );
          return [
            buildSolutionOutput({
              baseConfig,
              primaryFuel: this.primaryFuel,
              targetPower: this.targetPower,
              inputInterval: this.inputInterval,
              inputSourceId: this.inputSource.id,
              rateLimitPerMin: null,
              isRateLimited: false,
              excludeBelt: this.excludeBelt,
              batteryCapacity: this.batteryCapacity,
              baseFuelPerSec: layeredBaseFuelPerSec,
              solution: null,
              oscillatingFuelPerSec: 0,
              baseDetails: layeredBaseDetails,
              fuelBOM,
            }),
          ];
        })()
      : this._getDirectBaseConfigs().map((directBaseConfig) => {
          const baseFuelPerSec =
            directBaseConfig.generators > 0
              ? directBaseConfig.generators / this.primaryFuel.burnTime
              : 0;
          // 旧路径：用 direct 台数合成简易 baseDetails，保持 BOM 可用
          const autoCount = directBaseConfig.generators;
          const details: BasePowerDetails = {
            corePower: CONSTANTS.BASE_POWER,
            manualLines: [],
            autoBaseCount: autoCount,
            autoBaseFuel: autoCount > 0 ? this.primaryFuel : undefined,
            totalBasePower: directBaseConfig.totalPower,
          };
          const fuelBOM = buildUnifiedBOM(
            details,
            null,
            0,
            this.primaryFuel,
            this.secondaryFuel,
            this.fuelOverrides,
            0,
            null,
            this.inputInterval,
            this.poolFuelStats,
          );
          return buildSolutionOutput({
            baseConfig: directBaseConfig,
            primaryFuel: this.primaryFuel,
            targetPower: this.targetPower,
            inputInterval: this.inputInterval,
            inputSourceId: this.inputSource.id,
            rateLimitPerMin: null,
            isRateLimited: false,
            excludeBelt: this.excludeBelt,
            batteryCapacity: this.batteryCapacity,
            baseFuelPerSec,
            solution: null,
            oscillatingFuelPerSec: 0,
            baseDetails: details,
            fuelBOM,
          });
        });

    const allOscillatingSolutions: OscillatingSolutionInput[] = [];
    if (baseConfig.totalPower < this.targetPower) {
      const mode = this.multiFuelMode ?? "auto";
      const secondary = this.secondaryFuel;
      if (mode === "primaryOnly" || !secondary) {
        allOscillatingSolutions.push(
          ...this.calculateOscillatingPlans(this.primaryFuel, baseConfig, true),
        );
      } else if (mode === "secondaryOnly") {
        allOscillatingSolutions.push(
          ...this.calculateOscillatingPlans(secondary, baseConfig, false),
        );
      } else if (mode === "mixed") {
        allOscillatingSolutions.push(
          ...this.calculateMixedOscillatingPlans(baseConfig),
        );
      } else if (mode === "legacy") {
        // 主+副各自单燃料全枚举，不跑混合
        allOscillatingSolutions.push(
          ...this.calculateOscillatingPlans(this.primaryFuel, baseConfig, true),
        );
        allOscillatingSolutions.push(
          ...this.calculateOscillatingPlans(secondary, baseConfig, false),
        );
      } else {
        // auto（默认）：主 + 副 + 混合联合竞争
        allOscillatingSolutions.push(
          ...this.calculateOscillatingPlans(this.primaryFuel, baseConfig, true),
        );
        allOscillatingSolutions.push(
          ...this.calculateOscillatingPlans(secondary, baseConfig, false),
        );
        allOscillatingSolutions.push(
          ...this.calculateMixedOscillatingPlans(baseConfig),
        );
      }
    }

    const uniqueSolutions: OscillatingSolutionInput[] = [];
    const seenSignatures = new Set<string>();
    for (const solution of allOscillatingSolutions) {
      const signature = this._buildSolutionSignature(solution);
      if (seenSignatures.has(signature)) {
        continue;
      }
      seenSignatures.add(signature);
      uniqueSolutions.push(solution);
    }

    const outputs: SolutionResult[] = [];
    for (const output of directBaseOutputs) {
      const result = this.simulator.simulateCycle(
        output.baseConfig,
        [],
        this.primaryFuel,
      );
      if (result.success) {
        const { success: _success, ...simulation } = result;
        outputs.push({ ...output, ...simulation });
      }
    }
    for (const solution of uniqueSolutions) {
      const oscillatingFuelPerSec = solution.branches
        ? solution.branches.reduce(
            (
              sum: number,
              branch: {
                denominator: number;
                branchInterval?: number;
                localDenominator?: number;
              },
            ) =>
              (() => {
                const branchInterval =
                  branch.branchInterval != null &&
                  Number.isFinite(branch.branchInterval) &&
                  branch.branchInterval > 0
                    ? branch.branchInterval
                    : this.inputInterval *
                      (branch.localDenominator ?? branch.denominator);
                if (
                  branchInterval === Infinity ||
                  branchInterval <= 0 ||
                  !Number.isFinite(branchInterval)
                ) {
                  return sum;
                }
                return sum + 1 / branchInterval;
              })(),
            0,
          )
        : 0;

      const branchLimits = (solution.branches || [])
        .map((b) => b.limiterSpeed)
        .filter((v): v is number => v != null && Number.isFinite(v));
      const anyLimited = (solution.branches || []).some(
        (b) => b.requiresLimiter,
      );
      const oscAvgPower = (solution.branches || []).reduce(
        (sum, branch) => sum + (branch.power ?? 0),
        0,
      );
      const fuelBOM = buildUnifiedBOM(
        layeredBaseDetails,
        solution.fuel,
        oscillatingFuelPerSec,
        this.primaryFuel,
        this.secondaryFuel,
        this.fuelOverrides,
        oscAvgPower,
        solution.branches,
        this.inputInterval,
        this.poolFuelStats,
      );
      outputs.push(
        buildSolutionOutput({
          baseConfig,
          primaryFuel: this.primaryFuel,
          targetPower: this.targetPower,
          inputInterval: this.inputInterval,
          inputSourceId: this.inputSource.id,
          rateLimitPerMin:
            branchLimits.length === 1
              ? branchLimits[0]
              : anyLimited
                ? (branchLimits[0] ?? null)
                : null,
          isRateLimited: anyLimited,
          excludeBelt: this.excludeBelt,
          batteryCapacity: this.batteryCapacity,
          baseFuelPerSec: layeredBaseFuelPerSec,
          solution,
          oscillatingFuelPerSec,
          baseDetails: layeredBaseDetails,
          fuelBOM,
        }),
      );
    }

    return outputs;
  }

  private _buildOutputSignature(solution: SolutionResult): string {
    const round = (value: number, digits: number): number => {
      const factor = 10 ** digits;
      return Math.round(value * factor) / factor;
    };
    const branchKey = (solution.oscillating || [])
      .map((b) => {
        const fid =
          b.fuelId ?? solution.oscillatingFuel?.id ?? solution.fuel.id;
        const lim =
          b.limiterSpeed == null || !Number.isFinite(b.limiterSpeed)
            ? "n"
            : String(b.limiterSpeed);
        return `${fid}:${b.denominator}:${lim}`;
      })
      .join(",");
    return [
      solution.isMixed ? "mix" : "mono",
      round(solution.baseConfig.totalPower, 1),
      solution.baseDetails?.autoBaseCount ?? 0,
      branchKey,
      solution.branchCount,
      round(solution.avgPower, 1),
      round(solution.waste, 1),
    ].join("|");
  }

  solveCandidates(): SolutionResult[] {
    if (!this.poolsFeasible) return [];
    const savedAuto = this.autoPlanBasePools;
    this.autoPlanBasePools = true;
    const trackA = savedAuto === false ? [] : this.runOscillationPipelines();
    this.autoPlanBasePools = false;
    const trackB = this.runOscillationPipelines();
    this.autoPlanBasePools = savedAuto;

    const merged: SolutionResult[] = [];
    const seenSignatures = new Set<string>();
    for (const sol of [...trackA, ...trackB]) {
      const signature = this._buildOutputSignature(sol);
      if (seenSignatures.has(signature)) continue;
      seenSignatures.add(signature);
      merged.push(sol);
    }

    for (const sol of merged) {
      sol.poolSimulated = true;
      sol.logSecondsPerPoint =
        sol.period > 0 ? sol.period / (sol.powerLog.length - 1) : 1;
      if (this.poolBasePower >= this.simulator.targetPower + this.maxWaste) {
        sol.poolOverSupply = {
          peakW: sol.avgPower,
          targetW: this.simulator.targetPower,
          overPercent: (100 * sol.waste) / this.simulator.targetPower,
        };
      }
    }
    return merged;
  }

  solve(): SudokuDecisionMatrix {
    return buildSudokuDecisionMatrix(
      this.solveCandidates(),
      this.secondaryFuel?.id,
    );
  }
}
