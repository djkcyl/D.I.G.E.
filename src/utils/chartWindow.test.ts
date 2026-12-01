import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildChartWindow,
  CHART_TIME_WINDOWS,
  MAX_CHART_WINDOW_POINTS,
  type PeriodicChartSeries,
} from "./chartWindow";

const seconds = (data: ReturnType<typeof buildChartWindow>, index: number) =>
  data.timeOffsetSeconds + index * data.secondsPerPoint;

describe("周期窗口：-0.5P 到 1.5P 的拼接", () => {
  const source: PeriodicChartSeries = {
    period: 12,
    secondsPerPoint: 3,
    battery: [90, 30, 85, 80],
    power: [100, 0, 200, 30],
    pool: [0, 20, 0, 20],
    burn: [[1, 1, 0, 0]],
  };

  it("保留负时间，且不把它统一截成 0", () => {
    const result = buildChartWindow(source, "cycle");
    const times = result.xValues.map((x) => seconds(result, x));
    assert.equal(times[0], -6);
    assert.equal(times.at(-1), 18);
    assert.equal(result.batteryData[0], 85);
    assert.equal(result.batteryData[1], 80);
    assert.equal(result.batteryData[2], 90);
    assert.equal(result.burnStateData[0][0], 0);
    assert.equal(result.burnStateData[0][1], 0);
  });

  it("后半段与前半段取样一致，告别错误的全零负相位", () => {
    const result = buildChartWindow(source, "cycle");
    assert.ok(result.batteryData.some((value) => value > 0));
    assert.equal(result.powerData[0], result.powerData[4]);
    assert.equal(result.poolData?.[0], result.poolData?.[4]);
    assert.equal(result.powerData[0], 200);
    assert.equal(result.poolData?.[0], 0);
  });
});

describe("时间窗口：从 0 开始，只聚合现有离散日志", () => {
  // 粗采样 + 长窗口：一个输出桶才真正包含多个原始点，能检验均值而非单点近邻。
  const source: PeriodicChartSeries = {
    period: 1200,
    secondsPerPoint: 400,
    battery: [80, 90, 100, 70, 10, 50, 60, 70, 90, 30, 90],
    power: [80, 40, 80, 40, 80, 40, 80, 40, 80, 40, 80],
    pool: [0, 10, 0, 10, 0, 10, 0, 10, 0, 10, 0],
    burn: [[1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]],
  };

  it("功率取均值，电池保留低谷，燃烧信号不会因分桶消失", () => {
    const result = buildChartWindow(source, "time", 604800);
    assert.equal(seconds(result, 0), 0);
    assert.equal(seconds(result, result.xValues.length - 1), 604800);
    assert.deepEqual(result.powerData.slice(0, 2), [60, 60]);
    assert.deepEqual(result.poolData?.slice(0, 2), [5, 5]);
    assert.equal(Math.min(...result.batteryData), 10);
    assert.equal(result.minVisibleSpanPoints > 0, true);
    assert.equal(
      result.burnStateData[0].some((value) => value > 0),
      true,
    );
  });

  it("保留缺省池日志字段，不把单一相位强行插值伪造精度", () => {
    const result = buildChartWindow(
      { ...source, pool: undefined },
      "time",
      604800,
    );
    assert.equal(result.poolData, undefined);
    assert.ok(result.powerData.every(Number.isFinite));
  });
});

describe("预算与边界", () => {
  const source: PeriodicChartSeries = {
    period: 3,
    secondsPerPoint: 1,
    battery: [20, 90, 10],
    power: [50, 20, 5],
    burn: [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ],
  };

  it("极短周期选 7 天也不会实体展开周期或超过 1000 点", () => {
    for (const window of CHART_TIME_WINDOWS) {
      const result = buildChartWindow(source, "time", window);
      for (const list of [
        result.batteryData,
        result.powerData,
        result.xValues,
        ...result.burnStateData,
      ]) {
        assert.ok(list.length <= MAX_CHART_WINDOW_POINTS);
        assert.ok(list.length >= 2);
        assert.ok(list.every(Number.isFinite));
      }
    }
  });

  it("七天窗口末端也必须聚合本桶，不能另插一个瞬时峰值", () => {
    const input: PeriodicChartSeries = {
      period: 70,
      secondsPerPoint: 10,
      battery: [50, 90, 40, 100, 30, 80, 60],
      power: [13000, 10000, 10000, 10000, 10000, 10000, 10000],
      pool: [6400, 5000, 5000, 5000, 5000, 5000, 5000],
      burn: [[1, 0, 0, 0, 0, 0, 1]],
    };
    const output = buildChartWindow(input, "time", 604800);
    const bucketSeconds = output.secondsPerPoint;
    const bucketStart = 604800 - bucketSeconds;
    const lastBucket = (series: number[]) => {
      const values: number[] = [];
      for (
        let i = Math.ceil(bucketStart / input.secondsPerPoint);
        i < Math.ceil(604800 / input.secondsPerPoint);
        i += 1
      ) {
        values.push(series[i % series.length] ?? 0);
      }
      assert.ok(values.length > 0);
      return values;
    };
    const mean = (series: number[]) => {
      const values = lastBucket(series);
      return values.reduce((sum, value) => sum + value, 0) / values.length;
    };

    assert.ok(mean(input.power) < 13000, "夹具必须区分桶均值与末端峰值");
    assert.equal(output.powerData.at(-1), mean(input.power));
    assert.equal(output.poolData?.at(-1), mean(input.pool ?? []));
    assert.equal(
      output.batteryData.at(-1),
      Math.min(...lastBucket(input.battery)),
    );
    assert.equal(output.burnStateData[0].at(-1), 1);
    assert.ok(output.xValues.length <= MAX_CHART_WINDOW_POINTS);
  });

  it("P = 0 和单点日志不会 NaN，也不虚构长周期", () => {
    const result = buildChartWindow(
      {
        period: 0,
        secondsPerPoint: 1,
        battery: [70],
        power: [0],
        burn: [[1]],
      },
      "cycle",
    );
    assert.equal(result.xValues.length, 2);
    assert.ok(result.xValues.every((x) => Number.isFinite(seconds(result, x))));
    assert.deepEqual(result.batteryData, [70, 70]);
    assert.equal(seconds(result, 0), 0);
    assert.equal(result.batteryData[0], 70);
  });

  it("空数据和长度不一致日志有明确行为", () => {
    const empty = buildChartWindow(
      { period: 60, secondsPerPoint: 1, battery: [], power: [], burn: [] },
      "time",
    );
    assert.deepEqual(empty.xValues, []);
    assert.throws(
      () =>
        buildChartWindow(
          {
            period: 60,
            secondsPerPoint: 1,
            battery: [1, 2, 3],
            power: [1, 2],
            burn: [],
          },
          "time",
        ),
      /inconsistent log lengths/,
    );
  });
});
