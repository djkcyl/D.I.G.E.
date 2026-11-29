import { type Fuel, resolveFuel } from "./constants";

/** Amounts stay exact here. Adjustment attempts choose their own 0.1/min steps. */
export function splitPoolFeedForFuel(
  fuel: Fuel | null | undefined,
  value: unknown,
) {
  const number = Number(value);
  const ratePerMin = Number.isFinite(number) && number > 0 ? number : 0;
  const fullSpeedPerMin = fuel && fuel.burnTime > 0 ? 60 / fuel.burnTime : 0;
  const active = ratePerMin > 0 && fullSpeedPerMin > 0;
  const residentCount = active
    ? Math.floor(ratePerMin / fullSpeedPerMin + 1e-9)
    : 0;
  const residentPerMin = residentCount * fullSpeedPerMin;
  const remainderPerMin = active ? Math.max(0, ratePerMin - residentPerMin) : 0;
  return {
    fuelId: fuel?.id ?? "none",
    active,
    clamped: false,
    ratePerMin,
    rateTenths: ratePerMin * 10,
    fullSpeedPerMin,
    residentCount,
    residentPerMin,
    remainderPerMin,
    remainderTenths: remainderPerMin * 10,
    needsOscillation: remainderPerMin > 1e-9,
  };
}

export function splitPoolFeed(
  fuelId: string,
  value: unknown,
  fuelOverrides?: Record<string, { power?: number; burnTime?: number }>,
) {
  return splitPoolFeedForFuel(resolveFuel(fuelId, fuelOverrides), value);
}
