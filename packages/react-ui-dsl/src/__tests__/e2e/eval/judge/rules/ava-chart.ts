import type { ChartAxisSummary, ChartProbeData, EvalDiagnostic, EvalRule } from "../types.ts";

/**
 * AntV AVA / CKB inspired visualization linter rules adapted for ECharts runtime options.
 *
 * Pure functions with zero browser or OpenUI DSL coupling — drop into any ECharts eval harness.
 * Reference rule taxonomy from AntV AVA (`@antv/chart-advisor` / `@antv/ckb`):
 * - Hard rules: data validity & chart-type invariants (e.g. negative pie slices, empty series).
 * - Soft rules: perceptual clarity & layout fit (e.g. pie slice count, indistinguishable slices,
 *   unordered temporal axis, single-point line, non-zero bar baseline, missing multi-series legend,
 *   long categories on vertical bars).
 */

const ISO_OR_DATE_PATTERNS = [
  /^\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[T\s]\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/,
  /^\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{2}(?::\d{2})?$/,
  /^\d{4}[-/]\d{1,2}$/,
  /^\d{10,13}$/,
];

function parseTemporalValue(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^\d{13}$/.test(s)) return Number(s);
  if (/^\d{10}$/.test(s)) return Number(s) * 1000;
  if (!ISO_OR_DATE_PATTERNS.some((re) => re.test(s))) return null;
  const normalized = s.includes("/") ? s.replace(/\//g, "-") : s;
  const ts = Date.parse(normalized);
  return Number.isFinite(ts) ? ts : null;
}

function isMonotonic(nums: number[]): boolean {
  if (nums.length <= 2) return true;
  let nonDecreasing = true;
  let nonIncreasing = true;
  for (let i = 1; i < nums.length; i++) {
    if (nums[i]! < nums[i - 1]!) nonDecreasing = false;
    if (nums[i]! > nums[i - 1]!) nonIncreasing = false;
  }
  return nonDecreasing || nonIncreasing;
}

function getCategoryAxis(chart: ChartProbeData): ChartAxisSummary | undefined {
  return chart.optionSummary?.axes.find((a) => a.type === "category" && a.categories.length > 0);
}

function getValueAxis(chart: ChartProbeData): ChartAxisSummary | undefined {
  return chart.optionSummary?.axes.find((a) => a.type === "value");
}

function withChartOption(
  charts: ChartProbeData[],
  fn: (chart: ChartProbeData) => EvalDiagnostic[],
): EvalDiagnostic[] {
  const out: EvalDiagnostic[] = [];
  for (const chart of charts) {
    if (!chart.optionSummary) continue;
    out.push(...fn(chart));
  }
  return out;
}

export const AVA_RULES: EvalRule[] = [
  {
    id: "ava.pie-negative-or-zero-total",
    source: "ava",
    description: "Pie/donut charts encode part-to-whole ratios and must not contain negative values or sum to <= 0.",
    evaluate: ({ probe }) =>
      withChartOption(probe.charts, (chart) => {
        const diags: EvalDiagnostic[] = [];
        for (const s of chart.optionSummary!.series) {
          if (s.type !== "pie") continue;
          if (s.negativeCount > 0) {
            diags.push({
              ruleId: "ava.pie-negative-or-zero-total",
              source: "ava",
              severity: "hard",
              dimension: "component_fit",
              message: `Pie chart #${chart.index + 1} contains ${s.negativeCount} negative slice value(s); pie charts cannot represent negative values.`,
              evidence: { chartIndex: chart.index, negativeCount: s.negativeCount, minValue: s.minValue },
              effect: { shortCircuit: "missing-data" },
            });
          } else if (s.totalPoints > 0 && s.sumValue <= 0) {
            diags.push({
              ruleId: "ava.pie-negative-or-zero-total",
              source: "ava",
              severity: "hard",
              dimension: "data_completeness",
              message: `Pie chart #${chart.index + 1} has non-positive total sum (${s.sumValue}); no visible slices can be drawn.`,
              evidence: { chartIndex: chart.index, totalPoints: s.totalPoints, sumValue: s.sumValue },
              effect: { shortCircuit: "missing-data" },
            });
          }
        }
        return diags;
      }),
  },

  {
    id: "ava.pie-too-many-slices",
    source: "ava",
    description: "AVA limit-series / diff-pie-sector: pie charts with > 8 slices become crowded and hard to compare.",
    evaluate: ({ probe }) =>
      withChartOption(probe.charts, (chart) => {
        const diags: EvalDiagnostic[] = [];
        for (const s of chart.optionSummary!.series) {
          if (s.type !== "pie") continue;
          if (s.validNumericPoints > 8) {
            diags.push({
              ruleId: "ava.pie-too-many-slices",
              source: "ava",
              severity: "soft",
              dimension: "component_fit",
              visualTag: "crowded",
              message: `Pie chart #${chart.index + 1} has ${s.validNumericPoints} slices (> 8), causing visual crowding; consider a horizontal bar chart or grouping tail items into "Other".`,
              evidence: { chartIndex: chart.index, sliceCount: s.validNumericPoints },
            });
          }
        }
        return diags;
      }),
  },

  {
    id: "ava.pie-indistinguishable-slices",
    source: "ava",
    description: "AVA diff-pie-sector: extreme skew with many tiny slices (<2% each) makes pie comparisons unreadable.",
    evaluate: ({ probe }) =>
      withChartOption(probe.charts, (chart) => {
        const diags: EvalDiagnostic[] = [];
        for (const s of chart.optionSummary!.series) {
          if (s.type !== "pie" || s.validNumericPoints < 4 || s.sumValue <= 0) continue;
          const numericSamples = s.sampleValues.filter((v): v is number => typeof v === "number" && v > 0);
          const tinyCount = numericSamples.filter((v) => v / s.sumValue < 0.02).length;
          if (tinyCount >= 3 && s.maxValue !== null && s.minValue !== null && s.minValue > 0 && s.maxValue / s.minValue > 50) {
            diags.push({
              ruleId: "ava.pie-indistinguishable-slices",
              source: "ava",
              severity: "soft",
              dimension: "component_fit",
              visualTag: "crowded",
              message: `Pie chart #${chart.index + 1} has extreme value skew (max/min > 50x) with ${tinyCount} tiny slices (<2% share); bar chart is more readable.`,
              evidence: { chartIndex: chart.index, tinyCount, maxValue: s.maxValue, minValue: s.minValue },
            });
          }
        }
        return diags;
      }),
  },

  {
    id: "ava.line-single-point",
    source: "ava",
    description: "AVA line-field-time-ordinal: line/area charts require >= 2 points to show a trend.",
    evaluate: ({ probe }) =>
      withChartOption(probe.charts, (chart) => {
        const diags: EvalDiagnostic[] = [];
        const lineSeries = chart.optionSummary!.series.filter((s) => s.type === "line");
        if (lineSeries.length === 0) return diags;
        const maxPoints = Math.max(...lineSeries.map((s) => s.validNumericPoints));
        if (maxPoints === 1) {
          diags.push({
            ruleId: "ava.line-single-point",
            source: "ava",
            severity: "soft",
            dimension: "component_fit",
            message: `Line chart #${chart.index + 1} has only 1 data point; a line cannot depict a trend (prefer a KPI Card or BarChart).`,
            evidence: { chartIndex: chart.index, maxPoints },
          });
        }
        return diags;
      }),
  },

  {
    id: "ava.timeseries-unordered",
    source: "ava",
    description: "AVA temporal order rule: time-series category labels on line/area charts must be sorted monotonically.",
    evaluate: ({ probe }) =>
      withChartOption(probe.charts, (chart) => {
        const hasLine = chart.optionSummary!.series.some((s) => s.type === "line");
        if (!hasLine) return [];
        const catAxis = getCategoryAxis(chart);
        if (!catAxis || catAxis.categories.length < 3) return [];

        const parsed = catAxis.categories.map(parseTemporalValue);
        const validCount = parsed.filter((v) => v !== null).length;
        if (validCount / catAxis.categories.length < 0.8) return [];

        const timestamps = parsed.filter((v): v is number => v !== null);
        if (!isMonotonic(timestamps)) {
          return [
            {
              ruleId: "ava.timeseries-unordered",
              source: "ava",
              severity: "soft",
              dimension: "layout_coherence",
              visualTag: "wrong-direction",
              message: `Time-series chart #${chart.index + 1} has unsorted temporal x-axis labels (${catAxis.categories.slice(0, 4).join(", ")}...), distorting trend direction.`,
              evidence: { chartIndex: chart.index, sampleCategories: catAxis.categories.slice(0, 8) },
            },
          ];
        }
        return [];
      }),
  },

  {
    id: "ava.bar-nonzero-baseline",
    source: "ava",
    description: "AVA bar-without-axis-min: bar charts encoding magnitude should start value axis at 0 when data are non-negative.",
    evaluate: ({ probe }) =>
      withChartOption(probe.charts, (chart) => {
        const barSeries = chart.optionSummary!.series.filter((s) => s.type === "bar");
        if (barSeries.length === 0) return [];
        const allNonNegative = barSeries.every((s) => s.negativeCount === 0);
        const valAxis = getValueAxis(chart);
        if (allNonNegative && valAxis?.hasExplicitNonZeroMin && (valAxis.explicitMin ?? 0) > 0) {
          return [
            {
              ruleId: "ava.bar-nonzero-baseline",
              source: "ava",
              severity: "soft",
              dimension: "component_fit",
              message: `Bar chart #${chart.index + 1} starts its value axis at ${valAxis.explicitMin} instead of 0, exaggerating visual differences.`,
              evidence: { chartIndex: chart.index, explicitMin: valAxis.explicitMin },
            },
          ];
        }
        return [];
      }),
  },

  {
    id: "ava.multi-series-missing-legend",
    source: "ava",
    description: "AVA multi-series clarity: charts with >= 2 series need distinct series names and a legend.",
    evaluate: ({ probe }) =>
      withChartOption(probe.charts, (chart) => {
        const series = chart.optionSummary!.series.filter(
          (s) => s.type === "line" || s.type === "bar" || s.type === "scatter" || s.type === "radar",
        );
        if (series.length < 2) return [];
        const namedCount = series.filter((s) => Boolean(s.name?.trim())).length;
        const distinctNames = new Set(series.map((s) => s.name?.trim()).filter(Boolean)).size;

        if (!chart.optionSummary!.hasLegend || namedCount < series.length || distinctNames < series.length) {
          return [
            {
              ruleId: "ava.multi-series-missing-legend",
              source: "ava",
              severity: "soft",
              dimension: "layout_coherence",
              visualTag: "weak-hierarchy",
              message: `Multi-series chart #${chart.index + 1} (${series.length} series) lacks a legend or distinct series names.`,
              evidence: {
                chartIndex: chart.index,
                seriesCount: series.length,
                hasLegend: chart.optionSummary!.hasLegend,
                distinctNames,
              },
            },
          ];
        }
        return [];
      }),
  },

  {
    id: "ava.long-category-vertical-bar",
    source: "ava",
    description: "AVA layout fit: vertical bar charts with many long category labels should rotate labels or switch to horizontal bars.",
    evaluate: ({ probe }) =>
      withChartOption(probe.charts, (chart) => {
        const hasBar = chart.optionSummary!.series.some((s) => s.type === "bar");
        if (!hasBar) return [];
        const xCat = chart.optionSummary!.axes.find((a) => a.axis === "x" && a.type === "category");
        if (!xCat || xCat.categories.length < 7) return [];
        const avgLen =
          xCat.categories.reduce((sum, c) => sum + c.length, 0) / xCat.categories.length;
        const rotated = typeof xCat.labelRotate === "number" && Math.abs(xCat.labelRotate) >= 15;
        if (avgLen >= 10 && !rotated && chart.width > 0 && chart.width / xCat.categories.length < 85) {
          return [
            {
              ruleId: "ava.long-category-vertical-bar",
              source: "ava",
              severity: "soft",
              dimension: "layout_coherence",
              visualTag: "crowded",
              message: `Vertical bar chart #${chart.index + 1} has ${xCat.categories.length} long x-axis labels (avg ${avgLen.toFixed(1)} chars) without rotation in ${Math.round(chart.width)}px width.`,
              evidence: {
                chartIndex: chart.index,
                categoryCount: xCat.categories.length,
                avgLabelLength: Number(avgLen.toFixed(1)),
                chartWidth: chart.width,
              },
            },
          ];
        }
        return [];
      }),
  },

  {
    id: "ava.degenerate-all-zero-series",
    source: "ava",
    description: "AVA data sanity: chart series whose non-null values are all 0 often indicates a broken binding or aggregation.",
    evaluate: ({ probe, dataModel }) =>
      withChartOption(probe.charts, (chart) => {
        const numericSeries = chart.optionSummary!.series.filter(
          (s) => s.validNumericPoints >= 2 && s.type !== "gauge",
        );
        if (numericSeries.length === 0) return [];
        const allZero = numericSeries.every((s) => s.zeroCount === s.validNumericPoints);
        if (!allZero) return [];

        // Check if the chart's underlying series array/field in dataModel actually has non-zero values
        // (avoids false positives on healthy all-0% packet-loss charts alongside unrelated non-zero KPIs)
        const seriesNames = numericSeries.map((s) => (s.name ?? "").toLowerCase()).filter(Boolean);
        let hasNonZeroInRelevantArray = false;
        let foundPrimaryArray = false;
        const inspectArrays = (val: unknown, depth: number): void => {
          if (depth > 4 || !val || typeof val !== "object") return;
          if (Array.isArray(val) && val.length >= 2) {
            const objs = val.filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === "object" && !Array.isArray(x));
            if (objs.length >= 2) {
              foundPrimaryArray = true;
              const keys = Object.keys(objs[0]!);
              const matchedKeys = seriesNames.length > 0
                ? keys.filter((k) => seriesNames.some((sn) => sn.includes(k.toLowerCase().slice(0, 4)) || k.toLowerCase().includes(sn.slice(0, 4))))
                : [];
              const targetKeys = matchedKeys.length > 0 ? matchedKeys : keys;
              for (const o of objs) {
                for (const k of targetKeys) {
                  const v = o[k];
                  if (typeof v === "number" && Number.isFinite(v) && v !== 0 && Math.abs(v) < 1_500_000_000) {
                    hasNonZeroInRelevantArray = true;
                    return;
                  }
                }
              }
            } else {
              for (const item of val) {
                if (typeof item === "number" && item !== 0) {
                  foundPrimaryArray = true;
                  hasNonZeroInRelevantArray = true;
                  return;
                }
              }
            }
            return;
          }
          if (!Array.isArray(val)) {
            for (const v of Object.values(val as Record<string, unknown>)) inspectArrays(v, depth + 1);
          }
        };
        inspectArrays(dataModel, 0);
        const hasNonZeroInput = foundPrimaryArray
          ? hasNonZeroInRelevantArray
          : JSON.stringify(dataModel).match(/:[\s]*[1-9]\d*(?:\.\d+)?/) !== null;
        if (!hasNonZeroInput) return [];

        return [
          {
            ruleId: "ava.degenerate-all-zero-series",
            source: "ava",
            severity: "soft",
            dimension: "data_completeness",
            message: `Chart #${chart.index + 1} renders all-zero values across ${numericSeries.length} series despite non-zero numbers in dataModel (likely wrong binding or aggregation).`,
            evidence: {
              chartIndex: chart.index,
              seriesCount: numericSeries.length,
              totalPoints: numericSeries.reduce((a, s) => a + s.validNumericPoints, 0),
            },
          },
        ];
      }),
  },

  {
    id: "echarts.line-symbols-without-path",
    source: "echarts",
    description: "Detects line/area charts with >= 2 points that painted dot symbols in ZRender but zero connecting line/polyline paths.",
    evaluate: ({ probe }) =>
      withChartOption(probe.charts, (chart) => {
        const lineSeries = chart.optionSummary!.series.filter(
          (s) => (s.type === "line" || s.type === "area") && s.validNumericPoints >= 2,
        );
        if (lineSeries.length === 0 || !chart.zrStats) return [];
        const lines = chart.zrStats.lineGraphicCount;
        const symbols = chart.zrStats.symbolGraphicCount;
        if (lines !== undefined && symbols !== undefined && lines === 0 && symbols >= 2) {
          return [
            {
              ruleId: "echarts.line-symbols-without-path",
              source: "echarts",
              severity: "soft",
              dimension: "component_fit",
              message: `Line chart #${chart.index + 1} rendered ${symbols} isolated point symbols with 0 connecting line paths (broken line/area continuity).`,
              evidence: { chartIndex: chart.index, lineGraphicCount: lines, symbolGraphicCount: symbols },
              effect: { capDimensions: { component_fit: 1 }, capOverall: 5, escalateVlm: true },
            },
          ];
        }
        return [];
      }),
  },

  {
    id: "chart.missing-semantic-labels",
    source: "ava",
    description: "G15: Detects charts that have no title, no legend, no axis name, and no named series, leaving metrics unidentifiable.",
    evaluate: ({ probe }) =>
      withChartOption(probe.charts, (chart) => {
        const opt = chart.optionSummary!;
        if (opt.series.length === 0) return [];
        const hasTitle = Boolean(opt.titleText?.trim());
        const hasAxisName = opt.axes.some((a) => Boolean(a.name?.trim()));
        const hasSeriesName = opt.series.some((s) => Boolean(s.name?.trim()));
        const hasLegend = opt.hasLegend && opt.legendItemCount > 0;
        if (!hasTitle && !hasAxisName && !hasSeriesName && !hasLegend) {
          return [
            {
              ruleId: "chart.missing-semantic-labels",
              source: "ava",
              severity: "soft",
              dimension: "format_quality",
              message: `Chart #${chart.index + 1} lacks title, legend, axis names, and series names; readers cannot tell what metric is plotted.`,
              evidence: { chartIndex: chart.index },
            },
          ];
        }
        return [];
      }),
  },

  {
    id: "chart.mixed-scale-single-axis",
    source: "ava",
    description: "G18: Detects multi-series charts sharing one Y axis when series max magnitudes differ by >= 100x.",
    evaluate: ({ probe }) =>
      withChartOption(probe.charts, (chart) => {
        const opt = chart.optionSummary!;
        const byAxis = new Map<number, Array<{ name: string; max: number }>>();
        for (const s of opt.series) {
          if ((s.type !== "line" && s.type !== "bar") || s.maxValue === null || s.maxValue <= 0) continue;
          const idx = s.yAxisIndex ?? 0;
          const list = byAxis.get(idx) ?? [];
          list.push({ name: s.name ?? `series#${s.index}`, max: s.maxValue });
          byAxis.set(idx, list);
        }
        const diags: EvalDiagnostic[] = [];
        for (const [axisIdx, list] of byAxis.entries()) {
          if (list.length < 2) continue;
          const sorted = [...list].sort((a, b) => b.max - a.max);
          const ratio = sorted[0]!.max / sorted[sorted.length - 1]!.max;
          if (ratio >= 100) {
            diags.push({
              ruleId: "chart.mixed-scale-single-axis",
              source: "ava",
              severity: "soft",
              dimension: "component_fit",
              visualTag: "weak-hierarchy",
              message: `Chart #${chart.index + 1} plots series "${sorted[0]!.name}" (max=${sorted[0]!.max}) and "${sorted[sorted.length - 1]!.name}" (max=${sorted[sorted.length - 1]!.max}) on one shared Y-axis (${Math.round(ratio)}x scale disparity), flattening the smaller series.`,
              evidence: { chartIndex: chart.index, yAxisIndex: axisIdx, ratio, series: sorted },
            });
          }
        }
        return diags;
      }),
  },

  {
    id: "chart.overcrowded-density",
    source: "ava",
    description: "G19: Detects charts packing too many categories (>60 bars/points) or too many simultaneous line series (>12) into a single small canvas.",
    specRefs: ["D-05"],
    evaluate: ({ probe }) =>
      withChartOption(probe.charts, (chart) => {
        const opt = chart.optionSummary!;
        const catAxis = getCategoryAxis(chart);
        const catCount = catAxis?.categoryCount ?? catAxis?.categories.length ?? 0;
        const barSeries = opt.series.filter((s) => s.type === "bar");
        const lineSeries = opt.series.filter((s) => s.type === "line");
        const diags: EvalDiagnostic[] = [];
        if (barSeries.length > 0 && catCount > 50 && chart.width / catCount < 10) {
          diags.push({
            ruleId: "chart.overcrowded-density",
            source: "ava",
            severity: "soft",
            dimension: "layout_coherence",
            visualTag: "crowded",
            message: `Bar chart #${chart.index + 1} packs ${catCount} categories into ${Math.round(chart.width)}px width (<10px per bar), causing severe visual crowding.`,
            evidence: { chartIndex: chart.index, catCount, chartWidth: chart.width },
            effect: { escalateVlm: true },
          });
        }
        if (lineSeries.length > 12) {
          diags.push({
            ruleId: "chart.overcrowded-density",
            source: "ava",
            severity: "soft",
            dimension: "layout_coherence",
            visualTag: "crowded",
            message: `Line chart #${chart.index + 1} overlays ${lineSeries.length} series in one plot ("spaghetti chart"), making individual lines unreadable.`,
            evidence: { chartIndex: chart.index, seriesCount: lineSeries.length },
            effect: { escalateVlm: true },
          });
        }
        return diags;
      }),
  },

  {
    id: "chart.timeseries-gap-flattened",
    source: "ava",
    description: "G20: Detects category-axis temporal charts where a large time gap (>=5x median step) is flattened into an equidistant line.",
    evaluate: ({ probe }) =>
      withChartOption(probe.charts, (chart) => {
        const catAxis = getCategoryAxis(chart);
        if (!catAxis || catAxis.categories.length < 4) return [];
        const parsed = catAxis.categories.map(parseTemporalValue);
        if (parsed.some((p) => p === null)) return [];
        const ts = parsed as number[];
        const diffs: number[] = [];
        for (let i = 1; i < ts.length; i++) {
          const d = ts[i]! - ts[i - 1]!;
          if (d > 0) diffs.push(d);
        }
        if (diffs.length < 3) return [];
        const sorted = [...diffs].sort((a, b) => a - b);
        const medianStep = sorted[Math.floor(sorted.length / 2)]!;
        const maxGap = sorted[sorted.length - 1]!;
        if (medianStep > 0 && maxGap >= medianStep * 5) {
          return [
            {
              ruleId: "chart.timeseries-gap-flattened",
              source: "ava",
              severity: "soft",
              dimension: "format_quality",
              message: `Chart #${chart.index + 1} uses an equidistant category axis across a ${Math.round(maxGap / medianStep)}x time gap (flattening missing dates into a straight line).`,
              evidence: { chartIndex: chart.index, medianStepMs: medianStep, maxGapMs: maxGap },
            },
          ];
        }
        return [];
      }),
  },

  {
    id: "chart.indistinguishable-series-colors",
    source: "ava",
    description: "G21: Detects multi-series charts whose series colors have minimal perceptual RGB distance (<28).",
    evaluate: ({ probe }) =>
      withChartOption(probe.charts, (chart) => {
        const parseHex = (c?: string): [number, number, number] | null => {
          if (!c) return null;
          const m = c.trim().match(/^#([0-9a-f]{6})$/i);
          if (m) {
            const hex = m[1]!;
            return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
          }
          const rgb = c.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
          if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
          return null;
        };
        const colored = chart.optionSummary!.series
          .map((s) => ({ name: s.name ?? `series#${s.index}`, raw: s.color, rgb: parseHex(s.color) }))
          .filter((x): x is { name: string; raw: string; rgb: [number, number, number] } => x.rgb !== null);
        if (colored.length < 2) return [];
        for (let i = 0; i < colored.length; i++) {
          for (let j = i + 1; j < colored.length; j++) {
            const a = colored[i]!.rgb;
            const b = colored[j]!.rgb;
            const dist = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
            if (dist < 28) {
              return [
                {
                  ruleId: "chart.indistinguishable-series-colors",
                  source: "ava",
                  severity: "soft",
                  dimension: "layout_coherence",
                  visualTag: "weak-hierarchy",
                  message: `Chart #${chart.index + 1} series "${colored[i]!.name}" (${colored[i]!.raw}) and "${colored[j]!.name}" (${colored[j]!.raw}) have nearly identical colors (RGB distance=${Math.round(dist)}).`,
                  evidence: { chartIndex: chart.index, a: colored[i]!.raw, b: colored[j]!.raw, dist },
                  effect: { escalateVlm: true },
                },
              ];
            }
          }
        }
        return [];
      }),
  },
];
