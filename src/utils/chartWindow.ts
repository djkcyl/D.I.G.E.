/**
 * 稳定周期日志的窗口取样与聚合。只处理现有数据，不仿真、不复制连续周期。
 * 让 SolutionChart 的缩放继续操作点下标，同时用 timeOffsetSeconds + 点下标×步长
 * 得到真实时间（周期模式允许负时间）。数组与分桶预算均为硬上限，0 新依赖。
 */

export type ChartDisplayMode = "cycle" | "time";
export const CHART_TIME_WINDOWS = [
  600, 1800, 7200, 43200, 86400, 604800,
] as const;
export type ChartTimeWindowSeconds = (typeof CHART_TIME_WINDOWS)[number];

export const MAX_CHART_WINDOW_POINTS = 1000;
const MIN_VISIBLE_SECONDS = 80;
const EPSILON = 1e-9;

export interface PeriodicChartSeries {
  /** 周期多少秒；0 表示无法确认周期，回退到原数据 */
  period: number;
  /** 已经是统一采样间隔的数组：共享同一周期锚点 */
  secondsPerPoint: number;
  battery: number[];
  power: number[];
  /** 缺省表示无法提供日志，由调用方按 poolSegment 另取实地曲线 */
  pool?: number[];
  burn: number[][];
}

export interface ChartWindowData {
  batteryData: number[];
  powerData: number[];
  poolData?: number[];
  burnStateData: number[][];
  /** x 仍是点下标，不强制 Chart.js 接受负的下标范围 */
  xValues: number[];
  secondsPerPoint: number;
  timeOffsetSeconds: number;
  maxX: number;
  minVisibleSpanPoints: number;
}

const pointIndex = (length: number, index: number): number =>
  ((index % length) + length) % length;

/** 取第 seconds 秒附近的离散点；电量可用前后点插值，离散功率则邻近取样。 */
function sampleAt(
  series: readonly number[],
  seconds: number,
  step: number,
  interpolate: boolean,
): number {
  if (series.length === 0) return 0;
  const rawPos = seconds / step;
  const nearest = pointIndex(series.length, Math.round(rawPos));
  if (!interpolate || series.length === 1) return series[nearest] ?? 0;

  const left = Math.floor(rawPos);
  const fraction = Math.max(0, Math.min(1, rawPos - left));
  const a = series[pointIndex(series.length, left)] ?? 0;
  const b = series[pointIndex(series.length, left + 1)] ?? a;
  return a + (b - a) * fraction;
}

/**
 * 只枚举本桶跨过的采样点而非整个周期数组。
 * 桶边界左闭右开；极窄桶没有命中中枢时至少邻近取一点，避免均值出现 NaN。
 */
function bucketSamples(
  series: readonly number[],
  bucketStart: number,
  bucketEnd: number,
  step: number,
  interpolate: boolean,
): number[] {
  const values: number[] = [];
  for (
    let index = Math.ceil(bucketStart / step - EPSILON);
    index < Math.ceil(bucketEnd / step - EPSILON);
    index += 1
  ) {
    values.push(series[pointIndex(series.length, index)] ?? 0);
  }
  if (values.length === 0) {
    values.push(
      sampleAt(series, (bucketStart + bucketEnd) / 2, step, interpolate),
    );
  }
  return values;
}

function bucketIndices(
  sampleCount: number,
  bucketCount: number,
  spanSeconds: number,
  offsetSeconds: number,
): { start: number; end: number } {
  const step = spanSeconds / bucketCount;
  return {
    start: offsetSeconds + sampleCount * step,
    end: offsetSeconds + (sampleCount + 1) * step,
  };
}

/**
 * 保持三种展示数据之间的时间轴完全一致：
 * - 平均功率（均值，适用于平均功率图）；
 * - 电量低谷（桶内最小观测值）；
 * - 燃烧存在性（至少有一点燃烧），而不是简单按命中率丢弃。
 */
function duplicateSinglePointLogs(
  input: PeriodicChartSeries,
): PeriodicChartSeries {
  const duplicate = (list: number[]) =>
    list.length === 1 ? [list[0] ?? 0, list[0] ?? 0] : list;
  return {
    ...input,
    battery: duplicate(input.battery),
    power: duplicate(input.power),
    ...(input.pool ? { pool: duplicate(input.pool) } : {}),
    burn: input.burn.map(duplicate),
  };
}

export function buildChartWindow(
  input: PeriodicChartSeries,
  mode: ChartDisplayMode,
  windowSeconds: ChartTimeWindowSeconds = 600,
): ChartWindowData {
  const source = duplicateSinglePointLogs(input);
  const count = source.battery.length;
  const rawStep = Number(source.secondsPerPoint);
  const step = Number.isFinite(rawStep) && rawStep > 0 ? rawStep : 1;
  const rawPeriod = Number(source.period);
  const period = Number.isFinite(rawPeriod) && rawPeriod > 0 ? rawPeriod : 0;
  const offset = period > 0 && mode === "cycle" ? -period / 2 : 0;

  if (
    (source.power.length > 0 && source.power.length !== count) ||
    (source.pool && source.pool.length > 0 && source.pool.length !== count) ||
    source.burn.some((series) => series.length > 0 && series.length !== count)
  ) {
    throw new Error("chartWindow: inconsistent log lengths");
  }

  // 保留无窗口 / 未知周期时的原始表现，不虚构 t = -P/2 或凭空填满 7 天。
  if (count === 0 || period <= 0) {
    const maxX = Math.max(0, count - 1);
    return {
      batteryData: [...source.battery],
      powerData: [...source.power],
      ...(source.pool ? { poolData: [...source.pool] } : {}),
      burnStateData: source.burn.map((series) => [...series]),
      xValues: Array.from({ length: count }, (_, index) => index),
      secondsPerPoint: step,
      timeOffsetSeconds: offset,
      maxX,
      minVisibleSpanPoints:
        count === 0 ? 0 : Math.min(count, MIN_VISIBLE_SECONDS / step),
    };
  }

  if (!CHART_TIME_WINDOWS.includes(windowSeconds)) {
    throw new Error(`chartWindow: unsupported window ${windowSeconds}`);
  }

  const span = mode === "cycle" ? period * 2 : windowSeconds;
  const desiredPoints = Math.min(
    MAX_CHART_WINDOW_POINTS,
    Math.max(2, Math.ceil(span / step) + 1),
  );
  // final = end−1 个桶；点在各桶起点，全范围仍精确覆盖 span。
  const bucketCount = desiredPoints - 1;
  const bucketStep = span / bucketCount;

  const summarize = (
    series: readonly number[],
    operation: (values: number[]) => number,
    interpolate = false,
  ) => {
    const output: number[] = [];
    for (let i = 0; i < bucketCount; i += 1) {
      const range = bucketIndices(i, bucketCount, span, offset);
      output.push(
        operation(
          bucketSamples(series, range.start, range.end, step, interpolate),
        ),
      );
    }
    const range = bucketIndices(bucketCount - 1, bucketCount, span, offset);
    output.push(
      mode === "cycle"
        ? sampleAt(series, offset + span, step, interpolate)
        : operation(
            bucketSamples(series, range.start, range.end, step, interpolate),
          ),
    );
    return output;
  };

  const average = (values: number[]) => {
    let total = 0;
    for (const value of values) total += value;
    return total / values.length;
  };
  const minimum = (values: number[]) => {
    let min = Infinity;
    for (const value of values) min = Math.min(min, value);
    return min;
  };
  const anyOn = (values: number[]) =>
    values.some((value) => value > 0) ? 1 : 0;

  const batteryData = summarize(source.battery, minimum, true);
  const powerData = summarize(source.power, average);
  const poolData = source.pool ? summarize(source.pool, average) : undefined;
  const burnStateData = source.burn.map((series) => summarize(series, anyOn));

  return {
    batteryData,
    powerData,
    poolData,
    burnStateData,
    xValues: Array.from({ length: desiredPoints }, (_, index) => index),
    secondsPerPoint: bucketStep,
    timeOffsetSeconds: offset,
    maxX: desiredPoints - 1,
    minVisibleSpanPoints: Math.min(
      desiredPoints,
      MIN_VISIBLE_SECONDS / bucketStep,
    ),
  };
}
