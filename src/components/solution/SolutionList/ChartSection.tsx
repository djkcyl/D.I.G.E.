import { useEffect, useRef, useState } from "react";
import { useI18n } from "../../../i18n";
import type { SolutionResult } from "../../../types/calc";
import {
  CHART_TIME_WINDOWS,
  type ChartDisplayMode,
  type ChartTimeWindowSeconds,
} from "../../../utils/chartWindow";
import { CONSTANTS } from "../../../utils/constants";
import Toggle from "../../ui/Toggle";
import SolutionChart from "../SolutionChart";

export interface ChartSectionProps {
  solution: SolutionResult | undefined;
  targetPower: number;
  minBatteryThreshold: number;
  preciseValues: boolean;
  setPreciseValues: React.Dispatch<React.SetStateAction<boolean>>;
  hideHoverDetails: boolean;
  setHideHoverDetails: React.Dispatch<React.SetStateAction<boolean>>;
  poolSegments?: import("../SolutionChart").PoolSegments;
}

const CONTROL_BUTTON =
  "inline-flex h-7 shrink-0 items-center gap-1 border px-2 text-xs select-none transition-colors";
const INACTIVE_BUTTON =
  "border-endfield-gray-light text-endfield-text/70 hover:border-endfield-yellow/60";
const ACTIVE_BUTTON =
  "border-endfield-yellow text-endfield-yellow bg-endfield-yellow/10";
const WINDOW_LABEL_KEYS: Record<ChartTimeWindowSeconds, string> = {
  600: "chartWindow10min",
  1800: "chartWindow30min",
  7200: "chartWindow2h",
  43200: "chartWindow12h",
  86400: "chartWindow1day",
  604800: "chartWindow7days",
};

export default function ChartSection({
  solution,
  targetPower,
  minBatteryThreshold,
  preciseValues,
  setPreciseValues,
  hideHoverDetails,
  setHideHoverDetails,
  poolSegments,
}: ChartSectionProps) {
  const { t } = useI18n();
  const [displayMode, setDisplayMode] = useState<ChartDisplayMode>("cycle");
  const [windowSeconds, setWindowSeconds] =
    useState<ChartTimeWindowSeconds>(600);
  const chartHeaderRef = useRef<HTMLDivElement>(null);
  const chartControlsRef = useRef<HTMLDivElement>(null);
  const chartDescRef = useRef<HTMLDivElement>(null);
  const [showChartDataDesc, setShowChartDataDesc] = useState(true);

  useEffect(() => {
    const headerEl = chartHeaderRef.current;
    if (!headerEl) return;

    const updateChartHeaderLayout = () => {
      const rowWidth = headerEl.clientWidth;
      const controlsWidth = chartControlsRef.current?.offsetWidth || 0;
      const descWidth = chartDescRef.current?.scrollWidth || 0;
      setShowChartDataDesc(rowWidth >= controlsWidth + descWidth + 24);
    };

    updateChartHeaderLayout();
    const observer = new ResizeObserver(updateChartHeaderLayout);
    observer.observe(headerEl);
    if (chartControlsRef.current) observer.observe(chartControlsRef.current);

    return () => observer.disconnect();
  }, []);

  const selectMode = (mode: ChartDisplayMode) => {
    setDisplayMode(mode);
  };
  const selectWindow = (seconds: ChartTimeWindowSeconds) => {
    setDisplayMode("time");
    setWindowSeconds(seconds);
  };

  return (
    <div className="bg-endfield-gray border border-endfield-gray-light p-2 sm:p-4">
      <div
        ref={chartHeaderRef}
        className="flex flex-wrap items-center justify-between gap-2 mb-2 relative"
      >
        <div
          ref={chartDescRef}
          className={`text-[11px] text-endfield-text/70 whitespace-nowrap ${
            showChartDataDesc
              ? "block"
              : "invisible absolute pointer-events-none"
          }`}
        >
          {displayMode === "time" ? t("chartTiledHint") : t("chartDataDesc")}
        </div>

        <div
          ref={chartControlsRef}
          className="ml-auto flex flex-wrap items-center justify-end gap-2"
        >
          <fieldset
            className="m-0 inline-flex border-0 p-0"
            aria-label={t("cycleChart")}
          >
            <legend className="sr-only">{t("cycleChart")}</legend>
            <button
              type="button"
              aria-pressed={displayMode === "cycle"}
              onClick={() => selectMode("cycle")}
              className={`${CONTROL_BUTTON} ${
                displayMode === "cycle" ? ACTIVE_BUTTON : INACTIVE_BUTTON
              }`}
            >
              {t("chartModeCycle")}
            </button>
            <button
              type="button"
              aria-pressed={displayMode === "time"}
              onClick={() => selectMode("time")}
              className={`${CONTROL_BUTTON} ${
                displayMode === "time" ? ACTIVE_BUTTON : INACTIVE_BUTTON
              }`}
            >
              {t("chartModeTime")}
            </button>
          </fieldset>

          <button
            type="button"
            role="switch"
            aria-checked={preciseValues}
            aria-label={t("preciseValues")}
            onClick={() => setPreciseValues((v) => !v)}
            onKeyDown={(e) => {
              if (e.key === " " || e.key === "Enter") {
                e.preventDefault();
                setPreciseValues((v) => !v);
              }
            }}
            className="inline-flex items-center gap-2 px-2 py-1.5 bg-endfield-dark/60 border border-endfield-gray-light hover:border-endfield-yellow/60 transition-colors text-xs text-endfield-text cursor-pointer select-none"
          >
            <Toggle
              checked={preciseValues}
              interactive={false}
              ariaLabel={t("preciseValues")}
            />
            <span>{t("preciseValues")}</span>
          </button>
          <button
            type="button"
            role="switch"
            aria-checked={!hideHoverDetails}
            aria-label={t("hoverDetails")}
            onClick={() => setHideHoverDetails((v) => !v)}
            onKeyDown={(e) => {
              if (e.key === " " || e.key === "Enter") {
                e.preventDefault();
                setHideHoverDetails((v) => !v);
              }
            }}
            className="inline-flex items-center gap-2 px-2 py-1.5 bg-endfield-dark/60 border border-endfield-gray-light hover:border-endfield-yellow/60 transition-colors text-xs text-endfield-text cursor-pointer select-none"
          >
            <Toggle
              checked={!hideHoverDetails}
              interactive={false}
              ariaLabel={t("hoverDetails")}
            />
            <span>{t("hoverDetails")}</span>
          </button>
        </div>
      </div>

      {
        <fieldset
          id="chart-window-choices"
          className="mb-2 flex flex-wrap gap-1 border-0 p-0"
          aria-label={t("chartTimeWindow")}
        >
          <legend className="sr-only">{t("chartTimeWindow")}</legend>
          {CHART_TIME_WINDOWS.map((seconds) => (
            <button
              key={seconds}
              type="button"
              className={`${CONTROL_BUTTON} ${
                seconds === windowSeconds ? ACTIVE_BUTTON : INACTIVE_BUTTON
              }`}
              aria-pressed={seconds === windowSeconds}
              onClick={() => selectWindow(seconds)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  selectWindow(seconds);
                }
              }}
            >
              {t(WINDOW_LABEL_KEYS[seconds])}
            </button>
          ))}
        </fieldset>
      }

      <SolutionChart
        poolSegments={poolSegments}
        solution={solution}
        targetPower={targetPower}
        minBatteryThreshold={minBatteryThreshold}
        batteryCapacity={CONSTANTS.BATTERY_CAPACITY}
        hideHoverDetails={hideHoverDetails}
        preciseValues={preciseValues}
        displayMode={displayMode}
        windowSeconds={windowSeconds}
      />
    </div>
  );
}
