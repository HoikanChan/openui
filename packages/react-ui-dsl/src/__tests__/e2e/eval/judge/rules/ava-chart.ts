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

const ORDINAL_OR_TEMPORAL_LABEL_RE =
  /^(?:\d{4}[-/.]\d{1,2}(?:[-/.]\d{1,2})?|\d{4}年(?:\d{1,2}月(?:\d{1,2}日)?)?|\d{1,2}月\d{1,2}日|\d{1,2}[-/.]\d{1,2}(?:\s+\d{1,2}:\d{2})?|\d{1,2}:\d{2}(?::\d{2})?|Q[1-4](?:\s*\d{2,4})?|\d{4}\s*Q[1-4]|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*(?:\s*\d{2,4})?|\d{1,2}月|第?\d+(?:天|周|月|季|年|小时|分钟|阶段|步)|(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*|周[一二三四五六日天]|星期[一二三四五六日天]|Day\s*\d+|Week\s*\d+|Month\s*\d+|Hour\s*\d+|T[+-]?\d+|v\d+(?:\.\d+)*|#?\d+|[\d.]+\s*[-~]\s*[\d.]+(?:%|ms|s|MB|GB)?)$/i;

const NON_ADDITIVE_METRIC_RE =
  /(latency|rtt|jitter|delay|temp|temperature|celsius|cpu|memory|utilization|usage|rate|ratio|percent|pct|score|health|sla|uptime|availability|延迟|时延|耗时|温度|利用率|使用率|占比率|评分|健康度|可用率|丢包率|成功率)/i;
const ADDITIVE_SHARE_RE =
  /(distribution|share|breakdown|proportion|composition|count|volume|sales|revenue|traffic|bytes|cost|budget|budget|占比|分布|构成|比例|份额|数量|人数|金额|营收|销量|流量|告警数|设备数)/i;

function isOrdinalOrTemporalLabel(label: string): boolean {
  const s = label.trim();
  if (!s) return false;
  return parseTemporalValue(s) !== null || ORDINAL_OR_TEMPORAL_LABEL_RE.test(s);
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
              dimension: "intent_fulfillment",
              message: `饼图 #${chart.index + 1} 包含 ${s.negativeCount} 个负值切片（饼图不能表示负数）`,
              evidence: { chartIndex: chart.index, negativeCount: s.negativeCount, minValue: s.minValue },
              effect: { shortCircuit: "missing-data", capDimensions: { intent_fulfillment: 0 }, capOverall: 1 },
            });
          } else if (s.totalPoints > 0 && s.sumValue <= 0) {
            diags.push({
              ruleId: "ava.pie-negative-or-zero-total",
              source: "ava",
              severity: "hard",
              dimension: "data_accuracy",
              message: `饼图 #${chart.index + 1} 切片总和 <= 0（${s.sumValue}），无法画出有效扇区`,
              evidence: { chartIndex: chart.index, totalPoints: s.totalPoints, sumValue: s.sumValue },
              effect: { shortCircuit: "missing-data", capDimensions: { data_accuracy: 0 }, capOverall: 1 },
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
              dimension: "intent_fulfillment",
              visualTag: "crowded",
              message: `饼图 #${chart.index + 1} 切片过多（${s.validNumericPoints} 片 > 8），拥挤难以比较，应改用水平柱状图或合并长尾项`,
              evidence: { chartIndex: chart.index, sliceCount: s.validNumericPoints },
              effect: { capDimensions: { intent_fulfillment: 1 }, capOverall: 5 },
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
              dimension: "intent_fulfillment",
              visualTag: "crowded",
              message: `饼图 #${chart.index + 1} 数值极度偏斜（最大/最小 > 50 倍且有 ${tinyCount} 个 <2% 极小切片），难以分辨`,
              evidence: { chartIndex: chart.index, tinyCount, maxValue: s.maxValue, minValue: s.minValue },
              effect: { capDimensions: { intent_fulfillment: 1 }, capOverall: 5 },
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
            dimension: "data_accuracy",
            message: `折线图 #${chart.index + 1} 仅渲染 1 个数据点，无法表现趋势（疑似数据缺失或选错图表）`,
            evidence: { chartIndex: chart.index, maxPoints },
            effect: { capDimensions: { data_accuracy: 0, intent_fulfillment: 0 }, capOverall: 2 },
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
              dimension: "intent_fulfillment",
              visualTag: "wrong-direction",
              message: `时序折线图 #${chart.index + 1} 的 X 轴时间标签乱序（${catAxis.categories.slice(0, 4).join(", ")}...），趋势方向失真`,
              evidence: { chartIndex: chart.index, sampleCategories: catAxis.categories.slice(0, 8) },
              effect: { capDimensions: { intent_fulfillment: 1 }, capOverall: 4 },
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
              dimension: "intent_fulfillment",
              message: `柱状图 #${chart.index + 1} 数值轴从 ${valAxis.explicitMin} 起步而非 0，夸大柱高视觉差异`,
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
              dimension: "visual_layout",
              visualTag: "weak-hierarchy",
              message: `多序列图表 #${chart.index + 1}（${series.length} 条序列）缺少图例或序列名称未区分`,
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
              severity: "info",
              dimension: "visual_layout",
              message: `竖向柱状图 #${chart.index + 1} 有 ${xCat.categories.length} 个长类目名（平均 ${avgLen.toFixed(1)} 字符）且未旋转，可考虑水平柱状图或依赖坐标轴自动省略`,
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
            dimension: "data_accuracy",
            message: `图表 #${chart.index + 1} 的 ${numericSeries.length} 条序列全为 0，但源数据存在非零值（疑似字段绑定错误）`,
            evidence: {
              chartIndex: chart.index,
              seriesCount: numericSeries.length,
              totalPoints: numericSeries.reduce((a, s) => a + s.validNumericPoints, 0),
            },
            effect: { capDimensions: { data_accuracy: 0 }, capOverall: 2 },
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
              dimension: "data_accuracy",
              message: `折线/面积图 #${chart.index + 1} 仅画了 ${symbols} 个孤立散点，0 条连线路径（图形渲染断裂）`,
              evidence: { chartIndex: chart.index, lineGraphicCount: lines, symbolGraphicCount: symbols },
              effect: { capDimensions: { data_accuracy: 1, intent_fulfillment: 0 }, capOverall: 3 },
            },
          ];
        }
        return [];
      }),
  },

  {
    id: "echarts.bar-or-pie-missing-graphics",
    source: "echarts",
    description: "Detects bar/pie charts that declare non-zero data points in ECharts options yet painted 0 bar rects or pie sectors in ZRender.",
    evaluate: ({ probe }) =>
      withChartOption(probe.charts, (chart) => {
        if (!chart.zrStats) return [];
        const diags: EvalDiagnostic[] = [];
        const opt = chart.optionSummary!;
        const barNonZero = opt.series.some(
          (s) => s.type === "bar" && s.validNumericPoints > 0 && s.zeroCount < s.validNumericPoints,
        );
        if (barNonZero && chart.zrStats.barGraphicCount === 0) {
          diags.push({
            ruleId: "echarts.bar-or-pie-missing-graphics",
            source: "echarts",
            severity: "hard",
            dimension: "data_accuracy",
            message: `柱状图 #${chart.index + 1} 配置了非零数据，但实际画布绘制了 0 根柱子（仅有坐标轴）`,
            evidence: { chartIndex: chart.index, barGraphicCount: chart.zrStats.barGraphicCount },
            effect: { shortCircuit: "missing-data", capDimensions: { data_accuracy: 0 }, capOverall: 1 },
          });
        }
        const piePositive = opt.series.some((s) => s.type === "pie" && s.validNumericPoints > 0 && s.sumValue > 0);
        if (piePositive && chart.zrStats.sectorGraphicCount === 0) {
          diags.push({
            ruleId: "echarts.bar-or-pie-missing-graphics",
            source: "echarts",
            severity: "hard",
            dimension: "data_accuracy",
            message: `饼图 #${chart.index + 1} 配置了正值切片，但实际画布绘制了 0 个扇区`,
            evidence: { chartIndex: chart.index, sectorGraphicCount: chart.zrStats.sectorGraphicCount },
            effect: { shortCircuit: "missing-data", capDimensions: { data_accuracy: 0 }, capOverall: 1 },
          });
        }
        return diags;
      }),
  },

  {
    id: "echarts.declared-chart-missing-in-dom",
    source: "echarts",
    description: "Detects when DSL declares chart component(s) (e.g. BarChart, LineChart, MiniChart) but rendered DOM contains 0 chart/SVG visual elements.",
    evaluate: ({ dsl, probe, inputAudit }) => {
      if (inputAudit?.isEmptyData || probe.hasRenderError) return [];
      const chartDeclRe = /\b(LineChart|BarChart|AreaChart|PieChart|RadarChart|ScatterChart|HorizontalBarChart|MiniChart|GaugeChart|HeatmapChart|TreemapChart)\s*\(/g;
      const matches = [...dsl.matchAll(chartDeclRe)].map((m) => m[1]!);
      if (matches.length === 0) return [];
      const uniqueDecls = [...new Set(matches)];
      const hasAnyChartOrSvg = probe.charts.length > 0 || (probe.mediaStats?.largeSvgCount ?? 0) > 0;
      if (hasAnyChartOrSvg) return [];
      return [
        {
          ruleId: "echarts.declared-chart-missing-in-dom",
          source: "echarts",
          severity: "soft",
          dimension: "data_accuracy",
          message: `DSL 声明了图表组件（${uniqueDecls.join("、")}），但页面 DOM 中未渲染出任何图表`,
          evidence: { declaredCharts: uniqueDecls, chartCount: probe.charts.length, largeSvgCount: probe.mediaStats?.largeSvgCount ?? 0 },
          effect: { capDimensions: { data_accuracy: 0, intent_fulfillment: 0 }, capOverall: 2 },
        },
      ];
    },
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
              dimension: "intent_fulfillment",
              message: `图表 #${chart.index + 1} 缺少标题、图例、轴名称与序列名，读者无法辨认指标含义`,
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
          if (ratio >= 50) {
            diags.push({
              ruleId: "chart.mixed-scale-single-axis",
              source: "ava",
              severity: "soft",
              dimension: "intent_fulfillment",
              visualTag: "weak-hierarchy",
              message: `图表 #${chart.index + 1} 将量级相差 ${Math.round(ratio)} 倍的序列 "${sorted[0]!.name}"(max=${sorted[0]!.max}) 与 "${sorted[sorted.length - 1]!.name}"(max=${sorted[sorted.length - 1]!.max}) 画在同一 Y 轴，小序列被压平贴底`,
              evidence: { chartIndex: chart.index, yAxisIndex: axisIdx, ratio, series: sorted },
              effect: { capDimensions: { intent_fulfillment: 1 }, capOverall: 5 },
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
        if (barSeries.length > 0 && catCount > 60 && chart.width / catCount < 8) {
          diags.push({
            ruleId: "chart.overcrowded-density",
            source: "ava",
            severity: "info",
            dimension: "visual_layout",
            message: `柱状图 #${chart.index + 1} 包含 ${catCount} 个类目，建议依赖 X 轴抽稀省略或分页/筛选展示`,
            evidence: { chartIndex: chart.index, catCount, chartWidth: chart.width },
          });
        }
        if (lineSeries.length > 8) {
          diags.push({
            ruleId: "chart.overcrowded-density",
            source: "ava",
            severity: "soft",
            dimension: "intent_fulfillment",
            visualTag: "crowded",
            message: `折线图 #${chart.index + 1} 叠加了 ${lineSeries.length} 条折线（>8 条变意大利面条图），难以分辨`,
            evidence: { chartIndex: chart.index, seriesCount: lineSeries.length },
            effect: { capDimensions: { intent_fulfillment: 1, visual_layout: 1 }, capOverall: 5 },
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
              dimension: "intent_fulfillment",
              message: `图表 #${chart.index + 1} 使用等距类目轴跨越 ${Math.round(maxGap / medianStep)} 倍时间断层，将缺失时段拉平为直线`,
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
                  dimension: "visual_layout",
                  visualTag: "weak-hierarchy",
                  message: `图表 #${chart.index + 1} 序列 "${colored[i]!.name}" 与 "${colored[j]!.name}" 颜色过于接近（RGB 距离 ${Math.round(dist)}）`,
                  evidence: { chartIndex: chart.index, a: colored[i]!.raw, b: colored[j]!.raw, dist },
                },
              ];
            }
          }
        }
        return [];
      }),
  },

  // ── Black-box Chart Rationality Rules ─────────────────────────────────────

  {
    id: "ava.bar-sparse-misaligned-groups",
    source: "ava",
    description: "Detects multi-series bar/line charts whose series occupy disjoint x-axis positions (0 categories with >=2 series), making side-by-side comparison broken/weird.",
    evaluate: ({ probe }) =>
      withChartOption(probe.charts, (chart) => {
        const series = chart.optionSummary!.series.filter(
          (s) => (s.type === "bar" || s.type === "line") && s.validNumericPoints > 0 && s.sampleValues.length >= 2,
        );
        if (series.length < 2) return [];
        const maxLen = Math.max(...series.map((s) => s.sampleValues.length));
        if (maxLen < 2) return [];
        let overlappingCategories = 0;
        let singleSeriesCategories = 0;
        for (let i = 0; i < maxLen; i++) {
          let activeAtI = 0;
          for (const s of series) {
            const v = s.sampleValues[i];
            if (typeof v === "number" && Number.isFinite(v)) activeAtI++;
          }
          if (activeAtI >= 2) overlappingCategories++;
          else if (activeAtI === 1) singleSeriesCategories++;
        }
        if (overlappingCategories === 0 && singleSeriesCategories >= 2) {
          return [
            {
              ruleId: "ava.bar-sparse-misaligned-groups",
              source: "ava",
              severity: "soft",
              dimension: "intent_fulfillment",
              visualTag: "wrong-direction",
              message: `多序列图表 #${chart.index + 1}（${series.length} 条序列）在每个 X 轴类目上完全错开，无任何共同类目可并排对比（稀疏错位）`,
              evidence: { chartIndex: chart.index, seriesCount: series.length, singleSeriesCategories, overlappingCategories },
              effect: { capDimensions: { intent_fulfillment: 0 }, capOverall: 2 },
            },
          ];
        }
        return [];
      }),
  },

  {
    id: "ava.pie-single-slice",
    source: "ava",
    description: "Detects pie charts with only 1 positive slice (100% solid circle conveys no breakdown).",
    evaluate: ({ probe }) =>
      withChartOption(probe.charts, (chart) => {
        const diags: EvalDiagnostic[] = [];
        for (const s of chart.optionSummary!.series) {
          if (s.type !== "pie") continue;
          const positiveCount = s.sampleValues.filter((v): v is number => typeof v === "number" && v > 0).length;
          if (s.validNumericPoints === 1 || (s.totalPoints >= 1 && positiveCount === 1)) {
            diags.push({
              ruleId: "ava.pie-single-slice",
              source: "ava",
              severity: "soft",
              dimension: "intent_fulfillment",
              message: `饼图 #${chart.index + 1} 仅有 1 个有效切片（100% 整圆无占比对比意义，应改用指标卡片）`,
              evidence: { chartIndex: chart.index, validNumericPoints: s.validNumericPoints, positiveCount },
              effect: { capDimensions: { intent_fulfillment: 1 }, capOverall: 4 },
            });
          }
        }
        return diags;
      }),
  },

  {
    id: "ava.pie-on-non-additive-metric",
    source: "ava",
    description: "Detects pie charts plotting non-additive metrics (e.g. CPU %, latency ms, temperature, SLA) that cannot meaningfully sum to a whole.",
    evaluate: ({ probe, userInput }) =>
      withChartOption(probe.charts, (chart) => {
        const opt = chart.optionSummary!;
        const hasPie = opt.series.some((s) => s.type === "pie" && s.validNumericPoints >= 2);
        if (!hasPie) return [];
        const contextText = [
          opt.titleText ?? "",
          ...opt.series.map((s) => s.name ?? ""),
          userInput ?? "",
        ].join(" ");
        if (NON_ADDITIVE_METRIC_RE.test(contextText) && !ADDITIVE_SHARE_RE.test(contextText)) {
          return [
            {
              ruleId: "ava.pie-on-non-additive-metric",
              source: "ava",
              severity: "soft",
              dimension: "intent_fulfillment",
              message: `饼图 #${chart.index + 1} 用于展示不可加和指标（如延迟/利用率/温度/评分，无法组成 100% 整体，应改用柱状图）`,
              evidence: { chartIndex: chart.index, contextText: contextText.slice(0, 120) },
              effect: { capDimensions: { intent_fulfillment: 1 }, capOverall: 4 },
            },
          ];
        }
        return [];
      }),
  },

  {
    id: "ava.line-on-nominal-categories",
    source: "ava",
    description: "Detects line/area charts connecting unordered nominal categories (e.g. regions, devices, departments) instead of temporal/ordinal dimensions.",
    evaluate: ({ probe }) =>
      withChartOption(probe.charts, (chart) => {
        const hasLine = chart.optionSummary!.series.some((s) => s.type === "line" || s.type === "area");
        if (!hasLine) return [];
        const xCat = chart.optionSummary!.axes.find((a) => a.axis === "x" && a.type === "category");
        if (!xCat || xCat.categories.length < 3) return [];
        const ordinalCount = xCat.categories.filter(isOrdinalOrTemporalLabel).length;
        if (ordinalCount === 0) {
          return [
            {
              ruleId: "ava.line-on-nominal-categories",
              source: "ava",
              severity: "soft",
              dimension: "intent_fulfillment",
              message: `折线/面积图 #${chart.index + 1} 将无序离散分类（${xCat.categories.slice(0, 4).join("、")}）连成折线，易误导为连续趋势，应改用柱状图`,
              evidence: { chartIndex: chart.index, sampleCategories: xCat.categories.slice(0, 6) },
              effect: { capDimensions: { intent_fulfillment: 1 }, capOverall: 5 },
            },
          ];
        }
        return [];
      }),
  },

  {
    id: "ava.chart-aspect-or-size-broken",
    source: "ava",
    description: "Detects charts whose rendered canvas is collapsed too short (<120px), too narrow (<180px), or severely stretched (aspect ratio >8).",
    evaluate: ({ probe }) => {
      const diags: EvalDiagnostic[] = [];
      for (const chart of probe.charts) {
        if (chart.width <= 0 || chart.height <= 0) continue;
        const aspect = chart.width / chart.height;
        if (chart.height < 120 || chart.width < 180 || aspect > 8) {
          diags.push({
            ruleId: "ava.chart-aspect-or-size-broken",
            source: "ava",
            severity: "soft",
            dimension: "visual_layout",
            visualTag: "clipped",
            message: `图表 #${chart.index + 1} 渲染尺寸比例畸形（${Math.round(chart.width)}x${Math.round(chart.height)}px，宽高比 ${aspect.toFixed(1)}），图形被压扁难以阅读`,
            evidence: { chartIndex: chart.index, width: chart.width, height: chart.height, aspect: Number(aspect.toFixed(1)) },
            effect: { capDimensions: { visual_layout: 0 }, capOverall: 4 },
          });
        }
      }
      return diags;
    },
  },

  {
    id: "chart.axis-unit-magnitude-mismatch",
    source: "ava",
    description: "Detects Y-axis declaring scaled units (万元/亿/GB/TB) while plotted series still use raw unscaled magnitudes (>=100,000).",
    evaluate: ({ probe }) =>
      withChartOption(probe.charts, (chart) => {
        const opt = chart.optionSummary!;
        const maxSeries = opt.series.reduce((m, s) => Math.max(m, s.maxValue ?? 0), 0);
        if (maxSeries < 100_000) return [];
        for (const yAxis of opt.axes.filter((a) => a.axis === "y" && a.name)) {
          if (/(万元|亿元|GB|TB)/i.test(yAxis.name!)) {
            return [
              {
                ruleId: "chart.axis-unit-magnitude-mismatch",
                source: "ava",
                severity: "soft",
                dimension: "data_accuracy",
                message: `图表 #${chart.index + 1} Y 轴单位标注为 "${yAxis.name}"，但绘制数值高达 ${maxSeries}（疑似未换算量级，相差千倍/万倍）`,
                evidence: { chartIndex: chart.index, yAxisName: yAxis.name, maxSeries },
                effect: { capDimensions: { data_accuracy: 1 }, capOverall: 3 },
              },
            ];
          }
        }
        return [];
      }),
  },
];
