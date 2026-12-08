import { describe, expect, it, vi } from "vitest";
import {
  detectTextClipping,
  detectTextOverlaps,
  evaluateDeterministic,
  evaluateFixtureWithPipeline,
  type ChartProbeData,
  type EvalRule,
  type LlmJudgeAdapter,
  type ProbeSnapshot,
} from "../index.ts";

function makeBaseProbe(overrides: Partial<ProbeSnapshot> = {}): ProbeSnapshot {
  return {
    fixtureId: "test-fixture",
    containerRect: { width: 900, height: 420 },
    hasRenderError: false,
    visibleText: "Revenue Report Q1 12000 Q2 15000 North America Europe",
    visibleTextLength: 54,
    textNodes: [],
    tableStats: { tableCount: 0, dataRowCount: 0, emptyStateCount: 0, emptyStateTexts: [] },
    emptyIndicatorTexts: [],
    horizontalOverflows: [],
    verticalStackMetrics: null,
    charts: [],
    consoleWarnings: [],
    pageErrors: [],
    probeDurationMs: 12,
    ...overrides,
  };
}

function makeChart(overrides: Partial<ChartProbeData> = {}): ChartProbeData {
  return {
    index: 0,
    renderer: "canvas",
    width: 600,
    height: 300,
    hasEChartsInstance: true,
    ariaLabel: "Bar chart showing quarterly revenue",
    optionSummary: {
      hasLegend: true,
      legendItemCount: 1,
      hasTooltip: true,
      axes: [
        {
          axis: "x",
          type: "category",
          categories: ["Q1", "Q2", "Q3"],
          hasExplicitNonZeroMin: false,
          hasFormatter: false,
        },
        {
          axis: "y",
          type: "value",
          categories: [],
          hasExplicitNonZeroMin: false,
          hasFormatter: false,
        },
      ],
      series: [
        {
          index: 0,
          type: "bar",
          name: "Revenue",
          totalPoints: 3,
          validNumericPoints: 3,
          nullOrNaNPoints: 0,
          nonNumericStringSamples: [],
          zeroCount: 0,
          negativeCount: 0,
          distinctValueCount: 3,
          minValue: 12000,
          maxValue: 18000,
          sumValue: 45000,
          sampleValues: [12000, 15000, 18000],
        },
      ],
    },
    zrStats: {
      displayCount: 25,
      dataGraphicCount: 3,
      textBoxes: [
        { text: "Q1", x: 100, y: 260, width: 20, height: 14 },
        { text: "Q2", x: 260, y: 260, width: 20, height: 14 },
        { text: "Q3", x: 420, y: 260, width: 20, height: 14 },
      ],
    },
    canvasStats: { nonEmptyPixelRatio: 0.12, sampledPixels: 5000, width: 600, height: 300 },
    ...overrides,
  };
}

describe("AVA visualization rules", () => {
  it("flags negative pie slice values as hard failure", () => {
    const chart = makeChart({
      optionSummary: {
        hasLegend: true,
        legendItemCount: 2,
        hasTooltip: true,
        axes: [],
        series: [
          {
            index: 0,
            type: "pie",
            name: "Share",
            totalPoints: 2,
            validNumericPoints: 2,
            nullOrNaNPoints: 0,
            nonNumericStringSamples: [],
            zeroCount: 0,
            negativeCount: 1,
            distinctValueCount: 2,
            minValue: -15,
            maxValue: 80,
            sumValue: 65,
            sampleValues: [-15, 80],
          },
        ],
      },
    });
    const res = evaluateDeterministic({
      fixtureId: "pie-neg",
      dsl: "root = PieChart()",
      dataModel: { rows: [{ name: "A", v: -15 }, { name: "B", v: 80 }] },
      probe: makeBaseProbe({ charts: [chart] }),
    });
    expect(res.shouldShortCircuit).toBe(true);
    expect(res.hardDiagnostics.some((d) => d.ruleId === "ava.pie-negative-or-zero-total")).toBe(true);
  });

  it("flags pie chart with > 8 slices as crowded soft violation", () => {
    const chart = makeChart({
      optionSummary: {
        hasLegend: true,
        legendItemCount: 12,
        hasTooltip: true,
        axes: [],
        series: [
          {
            index: 0,
            type: "pie",
            name: "Regions",
            totalPoints: 12,
            validNumericPoints: 12,
            nullOrNaNPoints: 0,
            nonNumericStringSamples: [],
            zeroCount: 0,
            negativeCount: 0,
            distinctValueCount: 12,
            minValue: 5,
            maxValue: 40,
            sumValue: 200,
            sampleValues: [40, 30, 25, 20, 15, 15, 12, 10, 10, 9, 9, 5],
          },
        ],
      },
    });
    const res = evaluateDeterministic({
      fixtureId: "pie-many",
      dsl: "root = PieChart()",
      dataModel: {},
      probe: makeBaseProbe({ charts: [chart] }),
    });
    expect(res.softDiagnostics.some((d) => d.ruleId === "ava.pie-too-many-slices")).toBe(true);
    expect(res.visualIssues).toContain("crowded");
    expect(res.shouldEscalateToVlm).toBe(true);
  });

  it("flags unsorted temporal x-axis on line charts (ava.timeseries-unordered)", () => {
    const chart = makeChart({
      optionSummary: {
        hasLegend: true,
        legendItemCount: 1,
        hasTooltip: true,
        axes: [
          {
            axis: "x",
            type: "category",
            categories: ["2026-05-03", "2026-05-01", "2026-05-04", "2026-05-02"],
            hasExplicitNonZeroMin: false,
            hasFormatter: false,
          },
          { axis: "y", type: "value", categories: [], hasExplicitNonZeroMin: false, hasFormatter: false },
        ],
        series: [
          {
            index: 0,
            type: "line",
            name: "Throughput",
            totalPoints: 4,
            validNumericPoints: 4,
            nullOrNaNPoints: 0,
            nonNumericStringSamples: [],
            zeroCount: 0,
            negativeCount: 0,
            distinctValueCount: 4,
            minValue: 10,
            maxValue: 50,
            sumValue: 120,
            sampleValues: [10, 30, 50, 30],
          },
        ],
      },
    });
    const res = evaluateDeterministic({
      fixtureId: "ts-unordered",
      dsl: "root = LineChart()",
      dataModel: {},
      probe: makeBaseProbe({ charts: [chart] }),
    });
    expect(res.softDiagnostics.some((d) => d.ruleId === "ava.timeseries-unordered")).toBe(true);
    expect(res.visualIssues).toContain("wrong-direction");
  });

  it("flags bar non-zero baseline, single-point line, missing legend, and long unrotated bar categories", () => {
    const barChart = makeChart({
      width: 480,
      optionSummary: {
        hasLegend: false,
        legendItemCount: 0,
        hasTooltip: true,
        axes: [
          {
            axis: "x",
            type: "category",
            categories: [
              "Production-Cluster-East-01",
              "Production-Cluster-East-02",
              "Production-Cluster-West-01",
              "Production-Cluster-West-02",
              "Staging-Cluster-North-01",
              "Staging-Cluster-South-01",
              "Backup-Cluster-Central-01",
            ],
            hasExplicitNonZeroMin: false,
            hasFormatter: false,
          },
          {
            axis: "y",
            type: "value",
            categories: [],
            hasExplicitNonZeroMin: true,
            explicitMin: 50,
            hasFormatter: false,
          },
        ],
        series: [
          {
            index: 0,
            type: "bar",
            name: "In",
            totalPoints: 7,
            validNumericPoints: 7,
            nullOrNaNPoints: 0,
            nonNumericStringSamples: [],
            zeroCount: 0,
            negativeCount: 0,
            distinctValueCount: 7,
            minValue: 60,
            maxValue: 95,
            sumValue: 540,
            sampleValues: [60, 65, 70, 75, 85, 90, 95],
          },
          {
            index: 1,
            type: "bar",
            name: "Out",
            totalPoints: 7,
            validNumericPoints: 7,
            nullOrNaNPoints: 0,
            nonNumericStringSamples: [],
            zeroCount: 0,
            negativeCount: 0,
            distinctValueCount: 7,
            minValue: 55,
            maxValue: 88,
            sumValue: 490,
            sampleValues: [55, 62, 68, 71, 74, 72, 88],
          },
        ],
      },
    });
    const res = evaluateDeterministic({
      fixtureId: "bar-ava",
      dsl: "root = BarChart()",
      dataModel: {},
      probe: makeBaseProbe({ charts: [barChart] }),
    });
    const ids = res.softDiagnostics.map((d) => d.ruleId);
    expect(ids).toContain("ava.bar-nonzero-baseline");
    expect(ids).toContain("ava.multi-series-missing-legend");
    expect(ids).toContain("ava.long-category-vertical-bar");
  });
});

describe("Deterministic content, format, and geometry rules", () => {
  it("short-circuits blank render and empty table with non-empty dataModel", () => {
    const blank = evaluateDeterministic({
      fixtureId: "blank",
      dsl: "root = Card([])",
      dataModel: { items: [{ id: "srv-1", cpu: 82 }] },
      probe: makeBaseProbe({ visibleText: "", visibleTextLength: 0 }),
    });
    expect(blank.shouldShortCircuit).toBe(true);
    expect(blank.deterministicScore.overall).toBe(0);

    const emptyTable = evaluateDeterministic({
      fixtureId: "empty-table",
      dsl: "root = Table()",
      dataModel: { users: [{ name: "Alice", email: "alice@example.com" }, { name: "Bob", email: "bob@example.com" }] },
      probe: makeBaseProbe({
        visibleText: "Users Name Email No data",
        visibleTextLength: 24,
        tableStats: { tableCount: 1, dataRowCount: 0, emptyStateCount: 1, emptyStateTexts: ["No data"] },
        emptyIndicatorTexts: ["No data"],
      }),
    });
    expect(emptyTable.shouldShortCircuit).toBe(true);
    expect(emptyTable.deterministicScore.data_completeness).toBe(0);
    expect(emptyTable.deterministicScore.format_quality).toBe(0);
    expect(emptyTable.deterministicScore.overall).toBeLessThanOrEqual(3);
  });

  it("detects raw unformatted values and runtime error tokens", () => {
    const res = evaluateDeterministic({
      fixtureId: "fmt-bad",
      dsl: "root = Table()",
      dataModel: { host: "core-sw-01", util: 0.8512345, ts: 1714521600000 },
      probe: makeBaseProbe({
        visibleText: "core-sw-01 0.8512345 1714521600000 8,500% undefined",
        visibleTextLength: 51,
      }),
    });
    const ids = res.softDiagnostics.map((d) => d.ruleId);
    expect(ids).toContain("dom.error-or-placeholder-tokens");
    expect(ids).toContain("format.raw-unformatted-values");
  });

  it("detects chart text overlaps and clipping via bounding boxes", () => {
    const overlaps = detectTextOverlaps([
      { text: "2026-05-01 00:00", x: 100, y: 260, width: 90, height: 14 },
      { text: "2026-05-01 01:00", x: 130, y: 260, width: 90, height: 14 },
    ]);
    expect(overlaps.length).toBe(1);

    const clipped = detectTextClipping(
      [
        { text: "Inside", x: 20, y: 20, width: 40, height: 14 },
        { text: "OverflowRight", x: 560, y: 20, width: 80, height: 14 },
      ],
      { width: 600, height: 300 },
    );
    expect(clipped.map((c) => c.text)).toEqual(["OverflowRight"]);
  });
});

describe("3-tier evaluation pipeline", () => {
  it("short-circuits hard failures in tiered mode with zero LLM calls", async () => {
    const textInvoke = vi.fn();
    const vlmInvoke = vi.fn();
    const textAdapter: LlmJudgeAdapter = { modelId: "text-m", invoke: textInvoke };
    const vlmAdapter: LlmJudgeAdapter = { modelId: "vlm-m", invoke: vlmInvoke };

    const emptyChart = makeChart({
      optionSummary: {
        hasLegend: false,
        legendItemCount: 0,
        hasTooltip: true,
        axes: [{ axis: "x", type: "category", categories: ["A", "B"], hasExplicitNonZeroMin: false, hasFormatter: false }],
        series: [
          {
            index: 0,
            type: "line",
            name: "Temp",
            totalPoints: 2,
            validNumericPoints: 0,
            nullOrNaNPoints: 2,
            nonNumericStringSamples: [],
            zeroCount: 0,
            negativeCount: 0,
            distinctValueCount: 0,
            minValue: null,
            maxValue: null,
            sumValue: 0,
            sampleValues: [null, null],
          },
        ],
      },
    });

    const score = await evaluateFixtureWithPipeline(
      {
        fixtureId: "empty-chart",
        dsl: "root = LineChart()",
        dataModel: { points: [{ t: "A", v: 32 }, { t: "B", v: 41 }] },
        screenshotPath: "/tmp/empty-chart.png",
        probe: makeBaseProbe({ charts: [emptyChart] }),
      },
      { mode: "tiered", textAdapter, vlmAdapter },
    );

    expect(score.evaluation_stage).toBe("deterministic");
    expect(score.data_completeness).toBe(0);
    expect(score.overall).toBeLessThanOrEqual(3);
    expect(textInvoke).not.toHaveBeenCalled();
    expect(vlmInvoke).not.toHaveBeenCalled();
  });

  it("routes clean fixtures to L2 text-LLM without sending screenshot", async () => {
    const textInvoke = vi.fn().mockResolvedValue(
      JSON.stringify({
        component_fit: 3,
        data_completeness: 3,
        format_quality: 3,
        layout_coherence: 3,
        overall: 9,
        feedback: "Clean table with all records.",
        visual_issues: [],
      }),
    );
    const vlmInvoke = vi.fn();

    const score = await evaluateFixtureWithPipeline(
      {
        fixtureId: "clean-table",
        dsl: "root = Table()",
        dataModel: { rows: [{ name: "North America", revenue: 12000 }, { name: "Europe", revenue: 15000 }] },
        screenshotPath: "/tmp/clean.png",
        probe: makeBaseProbe({
          tableStats: { tableCount: 1, dataRowCount: 2, emptyStateCount: 0, emptyStateTexts: [] },
        }),
      },
      {
        mode: "tiered",
        textAdapter: { modelId: "text-m", invoke: textInvoke },
        vlmAdapter: { modelId: "vlm-m", invoke: vlmInvoke },
      },
    );

    expect(score.evaluation_stage).toBe("text-llm");
    expect(score.overall).toBe(9);
    expect(textInvoke).toHaveBeenCalledTimes(1);
    expect(textInvoke.mock.calls[0]![0].screenshotPath).toBeNull();
    expect(vlmInvoke).not.toHaveBeenCalled();
  });

  it("escalates directly to L3 VLM on geometric overlap and enforces layout_coherence guardrail", async () => {
    const textInvoke = vi.fn();
    const vlmInvoke = vi.fn().mockResolvedValue(
      JSON.stringify({
        component_fit: 3,
        data_completeness: 3,
        format_quality: 3,
        layout_coherence: 3, // intentionally over-optimistic VLM score to verify guardrail
        overall: 8,
        feedback: "Chart looks okay.",
        visual_issues: [],
      }),
    );

    const overlappingChart = makeChart({
      zrStats: {
        displayCount: 20,
        dataGraphicCount: 3,
        textBoxes: [
          { text: "LongCategoryLabel01", x: 100, y: 260, width: 110, height: 14 },
          { text: "LongCategoryLabel02", x: 120, y: 260, width: 110, height: 14 },
        ],
      },
    });

    const score = await evaluateFixtureWithPipeline(
      {
        fixtureId: "overlap-chart",
        dsl: "root = BarChart()",
        dataModel: { rows: [{ name: "Q1", v: 12000 }, { name: "Q2", v: 15000 }] },
        screenshotPath: "/tmp/overlap.png",
        probe: makeBaseProbe({ charts: [overlappingChart] }),
      },
      {
        mode: "tiered",
        textAdapter: { modelId: "text-m", invoke: textInvoke },
        vlmAdapter: { modelId: "vlm-m", invoke: vlmInvoke },
      },
    );

    expect(score.evaluation_stage).toBe("vlm");
    expect(textInvoke).not.toHaveBeenCalled();
    expect(vlmInvoke).toHaveBeenCalledTimes(1);
    expect(score.visual_issues).toContain("overlap");
    expect(score.layout_coherence).toBeLessThanOrEqual(2);
  });

  it("supports custom domain rules for internal migration", async () => {
    const customRule: EvalRule = {
      id: "corp.no-raw-ip-leak",
      source: "dom",
      description: "Internal policy example: disallow unmasked private IP in customer views.",
      evaluate: ({ probe }) =>
        /\b10\.\d+\.\d+\.\d+\b/.test(probe.visibleText)
          ? [
              {
                ruleId: "corp.no-raw-ip-leak",
                source: "dom",
                severity: "soft",
                dimension: "format_quality",
                message: "Detected raw 10.x internal IP.",
              },
            ]
          : [],
    };

    const score = await evaluateFixtureWithPipeline(
      {
        fixtureId: "corp-check",
        dsl: "root = Text()",
        dataModel: {},
        screenshotPath: null,
        probe: makeBaseProbe({ visibleText: "Host 10.20.30.40 active", visibleTextLength: 23 }),
      },
      { mode: "deterministic-only", customRules: [customRule] },
    );

    expect(score.diagnostics?.some((d) => d.ruleId === "corp.no-raw-ip-leak")).toBe(true);
    expect(score.format_quality).toBe(2);
  });

  it("escalates opaque painted canvas charts to VLM instead of false hard-failing data coverage", () => {
    const opaqueChart: ChartProbeData = {
      index: 0,
      renderer: "canvas",
      width: 600,
      height: 300,
      hasEChartsInstance: false,
      canvasStats: { nonEmptyPixelRatio: 0.08, sampledPixels: 5000, width: 600, height: 300 },
    };
    const res = evaluateDeterministic({
      fixtureId: "legacy-canvas-chart",
      dsl: "root = LineChart()",
      dataModel: { points: [{ label: "Alpha", val: 120 }, { label: "Beta", val: 240 }, { label: "Gamma", val: 360 }] },
      probe: makeBaseProbe({ visibleText: "Trend Chart", visibleTextLength: 11, charts: [opaqueChart] }),
    });
    expect(res.shouldShortCircuit).toBe(false);
    expect(res.shouldEscalateToVlm).toBe(true);
    expect(res.escalationReasons.some((r) => r.includes("opaque canvas"))).toBe(true);
  });
});
