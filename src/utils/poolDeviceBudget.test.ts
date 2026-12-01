import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CalcParams } from "../types/calc";
import { resolveFuel } from "./constants";
import { DEFAULT_PARAMS } from "./defaultParams";
import { FactoryDesigner } from "./FactoryDesigner";
import { poolPowerForRate } from "./oscBudget";

const fuel = resolveFuel("wulingHigh");
assert.ok(fuel, "测试需要武陵高容电池");

describe("设备预算与零头余量", () => {
  it("满速带恰好耗尽额度时，不能利用 0 回落默认预算继续找零头", () => {
    const base = poolPowerForRate(fuel, 1.5);
    assert.equal(base.feasible, true);
    assert.ok(base.bands.deviceCost > 0);
    const edge = poolPowerForRate(fuel, 1.6, {
      deviceLimit: base.bands.deviceCost,
    });
    assert.equal(edge.remainderDenominator, null);
    assert.equal(edge.remainderDeviceCost, 0);
    assert.equal(edge.deviceCost, base.bands.deviceCost);
    assert.equal(edge.feasible, false);
  });

  it("满速带本身超额时也明确不可行，不会伪造零头收益", () => {
    const base = poolPowerForRate(fuel, 1.5);
    const limited = poolPowerForRate(fuel, 1.6, {
      deviceLimit: base.bands.deviceCost - 1,
    });
    assert.equal(limited.feasible, false);
    assert.equal(limited.remainderDenominator, null);
    assert.equal(limited.deviceCost, base.bands.deviceCost);
  });

  it("单池可行但导致分支无法建立的配置，不把它计入实际可行池", () => {
    const params = {
      ...DEFAULT_PARAMS,
      targetPower: 30000,
      oscPools: [
        {
          id: "pool_over",
          fuelId: "wulingHigh",
          enabled: true,
          maxPerMin: 48,
          deviceLimit: 1,
        },
      ],
    } as CalcParams;
    const designer = new FactoryDesigner(params);
    assert.equal(
      designer.poolFeedSplit.some(
        (entry) => entry.deviceCost > entry.deviceLimit,
      ),
      true,
    );
    assert.equal(designer.poolBranches.length, 0);
  });
});
