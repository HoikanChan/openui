import { describe, expect, it, vi } from "vitest";
import {
  computeWeightedOverall,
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
    expect(res.shouldEscalateToVlm).toBe(false);

    const optInVlm = evaluateDeterministic(
      {
        fixtureId: "pie-many",
        dsl: "root = PieChart()",
        dataModel: {},
        probe: makeBaseProbe({ charts: [chart] }),
      },
      { enableVlmEscalation: true },
    );
    expect(optInVlm.shouldEscalateToVlm).toBe(true);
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
    const softIds = res.softDiagnostics.map((d) => d.ruleId);
    const allIds = res.diagnostics.map((d) => d.ruleId);
    expect(softIds).toContain("ava.bar-nonzero-baseline");
    expect(softIds).toContain("ava.multi-series-missing-legend");
    expect(allIds).toContain("ava.long-category-vertical-bar");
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
    expect(emptyTable.deterministicScore.data_accuracy).toBe(0);
    expect(emptyTable.deterministicScore.overall).toBeLessThanOrEqual(2);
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
    expect(score.data_accuracy).toBe(0);
    expect(score.overall).toBeLessThanOrEqual(2);
    expect(textInvoke).not.toHaveBeenCalled();
    expect(vlmInvoke).not.toHaveBeenCalled();
  });

  it("routes clean fixtures to L2 text-LLM without sending screenshot", async () => {
    const textInvoke = vi.fn().mockResolvedValue(
      JSON.stringify({
        data_accuracy: 3,
        intent_fulfillment: 3,
        visual_layout: 3,
        overall: 10,
        feedback: "无明显问题",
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
    expect(score.overall).toBe(10);
    expect(textInvoke).toHaveBeenCalledTimes(1);
    expect(textInvoke.mock.calls[0]![0].screenshotPath).toBeNull();
    expect(vlmInvoke).not.toHaveBeenCalled();
  });

  it("stays in L2 text-LLM by default even on geometric overlap (no-VLM default), and supports opt-in VLM escalation", async () => {
    const textInvoke = vi.fn().mockResolvedValue(
      JSON.stringify({
        data_accuracy: 3,
        intent_fulfillment: 3,
        visual_layout: 3, // intentionally over-optimistic to verify guardrail
        overall: 9,
        feedback: "无明显问题",
        visual_issues: [],
      }),
    );
    const vlmInvoke = vi.fn().mockResolvedValue(
      JSON.stringify({
        data_accuracy: 3,
        intent_fulfillment: 3,
        visual_layout: 3,
        overall: 9,
        feedback: "无明显问题",
        visual_issues: [],
      }),
    );

    const overlappingChart = makeChart({
      zrStats: {
        displayCount: 20,
        dataGraphicCount: 3,
        barGraphicCount: 3,
        textBoxes: [
          { text: "LongCategoryLabel01", x: 100, y: 260, width: 110, height: 14 },
          { text: "LongCategoryLabel02", x: 120, y: 260, width: 110, height: 14 },
        ],
      },
    });

    const noVlmScore = await evaluateFixtureWithPipeline(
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

    expect(noVlmScore.evaluation_stage).toBe("text-llm");
    expect(textInvoke).toHaveBeenCalledTimes(1);
    expect(vlmInvoke).not.toHaveBeenCalled();
    expect(noVlmScore.visual_issues).toContain("overlap");
    expect(noVlmScore.visual_layout).toBeLessThanOrEqual(2);

    const vlmScore = await evaluateFixtureWithPipeline(
      {
        fixtureId: "overlap-chart",
        dsl: "root = BarChart()",
        dataModel: { rows: [{ name: "Q1", v: 12000 }, { name: "Q2", v: 15000 }] },
        screenshotPath: "/tmp/overlap.png",
        probe: makeBaseProbe({ charts: [overlappingChart] }),
      },
      {
        mode: "tiered",
        enableVlmEscalation: true,
        textAdapter: { modelId: "text-m", invoke: textInvoke },
        vlmAdapter: { modelId: "vlm-m", invoke: vlmInvoke },
      },
    );

    expect(vlmScore.evaluation_stage).toBe("vlm");
    expect(vlmInvoke).toHaveBeenCalledTimes(1);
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
                dimension: "data_accuracy",
                message: "页面泄露了内网 10.x IP",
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
    expect(score.data_accuracy).toBe(2);
  });

  it("does not false hard-fail data coverage on opaque painted canvas charts, and only escalates when VLM is opted in", () => {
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
    expect(res.shouldEscalateToVlm).toBe(false);

    const optIn = evaluateDeterministic(
      {
        fixtureId: "legacy-canvas-chart",
        dsl: "root = LineChart()",
        dataModel: { points: [{ label: "Alpha", val: 120 }, { label: "Beta", val: 240 }, { label: "Gamma", val: 360 }] },
        probe: makeBaseProbe({ visibleText: "Trend Chart", visibleTextLength: 11, charts: [opaqueChart] }),
      },
      { enableVlmEscalation: true },
    );
    expect(optIn.shouldEscalateToVlm).toBe(true);
    expect(optIn.escalationReasons.some((r) => r.includes("opaque canvas"))).toBe(true);
  });

  it("applies 50/35/15 weighted overall with weakness gating, and catches 20 cards, unit wrap, partial empty table, and bad chart encodings", () => {
    // Core strong + minor layout flaw -> 9/10
    expect(computeWeightedOverall({ data_accuracy: 3, intent_fulfillment: 3, visual_layout: 1 })).toBe(9);
    // Core data defect -> gated <= 3 despite perfect intent/layout
    expect(computeWeightedOverall({ data_accuracy: 1, intent_fulfillment: 3, visual_layout: 3 })).toBeLessThanOrEqual(3);
    expect(computeWeightedOverall({ data_accuracy: 0, intent_fulfillment: 3, visual_layout: 3 })).toBeLessThanOrEqual(1);
    // Core intent defect -> gated <= 3
    expect(computeWeightedOverall({ data_accuracy: 3, intent_fulfillment: 0, visual_layout: 3 })).toBeLessThanOrEqual(3);

    // 20 Cards proliferation -> low score <= 3
    const cards20 = evaluateDeterministic({
      fixtureId: "cards-20",
      dsl: "root = Stack([])",
      dataModel: { devices: Array.from({ length: 20 }, (_, i) => ({ name: `d-${i}` })) },
      probe: makeBaseProbe({
        visibleText: "d-0 d-1 d-2 d-3 d-4 d-5",
        layoutAnomalies: {
          cardCount: 20,
          orphanGridRows: 0,
          maxSiblingHeightRatio: 1,
          emptyCardShellCount: 0,
          duplicateBlockTexts: [],
          overloadedCardFieldCounts: [],
          squishedTableColumns: [],
          unregisteredFragments: [],
          actionButtonTexts: [],
        },
      }),
    });
    expect(cards20.diagnostics.some((d) => d.ruleId === "geom.excessive-card-proliferation")).toBe(true);
    expect(cards20.deterministicScore.overall).toBeLessThanOrEqual(3);

    // Value + unit split across lines -> visual_layout penalized
    const unitWrap = evaluateDeterministic({
      fixtureId: "unit-wrap",
      dsl: "root = Card([])",
      dataModel: { bw: 1250 },
      probe: makeBaseProbe({
        visibleText: "1250 Mbps",
        layoutAnomalies: {
          cardCount: 1,
          orphanGridRows: 0,
          maxSiblingHeightRatio: 1,
          emptyCardShellCount: 0,
          duplicateBlockTexts: [],
          overloadedCardFieldCounts: [],
          squishedTableColumns: [],
          splitValueUnits: [{ text: "1250 Mbps", valuePart: "1250", unitPart: "Mbps", deltaY: 18 }],
          unregisteredFragments: [],
          actionButtonTexts: [],
        },
      }),
    });
    expect(unitWrap.diagnostics.some((d) => d.ruleId === "geom.value-unit-line-break")).toBe(true);
    expect(unitWrap.deterministicScore.visual_layout).toBeLessThanOrEqual(1);

    // Partial empty sub-table (1 good table + 1 No data table, like repair-GEN-00056) -> hard short-circuit
    const partialEmpty = evaluateDeterministic({
      fixtureId: "partial-empty-table",
      dsl: "root = Stack([])",
      dataModel: { peers: [{ ip: "10.0.0.1" }, { ip: "10.0.0.2" }] },
      probe: makeBaseProbe({
        visibleText: "Loopback 10.1.1.1 BGP No data",
        tableStats: {
          tableCount: 2,
          dataRowCount: 1,
          emptyStateCount: 1,
          emptyStateTexts: ["No data"],
          tables: [
            { index: 0, dataRowCount: 1, hasEmptyState: false, headers: ["IP"] },
            { index: 1, dataRowCount: 0, hasEmptyState: true, emptyStateText: "No data", headers: ["Peer"] },
          ],
        },
      }),
    });
    expect(partialEmpty.shouldShortCircuit).toBe(true);
    expect(partialEmpty.deterministicScore.overall).toBeLessThanOrEqual(1);

    // Sparse misaligned grouped bar chart (like valid-ch-bar-grouped) -> intent_fulfillment = 0, overall <= 2
    const sparseGroupedBar = makeChart({
      optionSummary: {
        hasLegend: true,
        legendItemCount: 2,
        hasTooltip: true,
        axes: [
          { axis: "x", type: "category", categories: ["Laptop", "Phone", "Tablet", "Monitor"], hasExplicitNonZeroMin: false, hasFormatter: false },
          { axis: "y", type: "value", categories: [], hasExplicitNonZeroMin: false, hasFormatter: false },
        ],
        series: [
          { index: 0, type: "bar", name: "North", totalPoints: 4, validNumericPoints: 2, nullOrNaNPoints: 2, nonNumericStringSamples: [], zeroCount: 0, negativeCount: 0, distinctValueCount: 2, minValue: 80, maxValue: 120, sumValue: 200, sampleValues: [120, null, 80, null] },
          { index: 1, type: "bar", name: "South", totalPoints: 4, validNumericPoints: 2, nullOrNaNPoints: 2, nonNumericStringSamples: [], zeroCount: 0, negativeCount: 0, distinctValueCount: 2, minValue: 60, maxValue: 90, sumValue: 150, sampleValues: [null, 90, null, 60] },
        ],
      },
    });
    const sparseRes = evaluateDeterministic({
      fixtureId: "sparse-bar",
      dsl: "root = BarChart()",
      dataModel: { rows: [{ p: "Laptop", v: 120 }] },
      probe: makeBaseProbe({ charts: [sparseGroupedBar] }),
    });
    expect(sparseRes.diagnostics.some((d) => d.ruleId === "ava.bar-sparse-misaligned-groups")).toBe(true);
    expect(sparseRes.deterministicScore.overall).toBeLessThanOrEqual(2);

    // Line chart on nominal categories (regions) -> flagged
    const nominalLine = makeChart({
      optionSummary: {
        hasLegend: true,
        legendItemCount: 1,
        hasTooltip: true,
        axes: [
          { axis: "x", type: "category", categories: ["北京", "上海", "广州", "深圳"], hasExplicitNonZeroMin: false, hasFormatter: false },
          { axis: "y", type: "value", categories: [], hasExplicitNonZeroMin: false, hasFormatter: false },
        ],
        series: [
          { index: 0, type: "line", name: "Sales", totalPoints: 4, validNumericPoints: 4, nullOrNaNPoints: 0, nonNumericStringSamples: [], zeroCount: 0, negativeCount: 0, distinctValueCount: 4, minValue: 100, maxValue: 400, sumValue: 1000, sampleValues: [100, 200, 300, 400] },
        ],
      },
    });
    const nomRes = evaluateDeterministic({
      fixtureId: "nominal-line",
      dsl: "root = LineChart()",
      dataModel: { rows: [{ city: "北京", sales: 100 }] },
      probe: makeBaseProbe({ charts: [nominalLine] }),
    });
    expect(nomRes.diagnostics.some((d) => d.ruleId === "ava.line-on-nominal-categories")).toBe(true);

    // Pie chart on non-additive metric (latency ms) and single-slice pie
    const badPie = makeChart({
      optionSummary: {
        titleText: "各节点平均延迟 (ms)",
        hasLegend: true,
        legendItemCount: 3,
        hasTooltip: true,
        axes: [],
        series: [
          { index: 0, type: "pie", name: "延迟", totalPoints: 3, validNumericPoints: 3, nullOrNaNPoints: 0, nonNumericStringSamples: [], zeroCount: 0, negativeCount: 0, distinctValueCount: 3, minValue: 12, maxValue: 85, sumValue: 137, sampleValues: [12, 40, 85] },
        ],
      },
    });
    expect(
      evaluateDeterministic({
        fixtureId: "pie-latency",
        dsl: "root = PieChart()",
        dataModel: {},
        probe: makeBaseProbe({ charts: [badPie] }),
      }).diagnostics.some((d) => d.ruleId === "ava.pie-on-non-additive-metric"),
    ).toBe(true);

    // Table column with standard '-' placeholder is info (not blank error), whereas blank column is capped <= 3
    const dashColRes = evaluateDeterministic({
      fixtureId: "dash-placeholder",
      dsl: "root = Table()",
      dataModel: { rows: [{ name: "a", unit: null }] },
      probe: makeBaseProbe({
        visibleText: "a -",
        tableStats: {
          tableCount: 1,
          dataRowCount: 1,
          emptyStateCount: 0,
          emptyStateTexts: [],
          columns: [
            { header: "名称", nonEmptyCount: 1, placeholderCount: 0, blankCount: 0, totalCells: 1, widthPx: 120, textAligns: ["left"], sampleValues: ["a"] },
            { header: "单位", nonEmptyCount: 0, placeholderCount: 1, blankCount: 0, totalCells: 1, widthPx: 80, textAligns: ["left"], sampleValues: ["-"] },
          ],
        },
      }),
    });
    expect(dashColRes.softDiagnostics).toHaveLength(0);

    const blankColRes = evaluateDeterministic({
      fixtureId: "blank-col",
      dsl: "root = Table()",
      dataModel: { rows: [{ name: "a", cpu: 50 }] },
      probe: makeBaseProbe({
        visibleText: "a",
        tableStats: {
          tableCount: 1,
          dataRowCount: 1,
          emptyStateCount: 0,
          emptyStateTexts: [],
          columns: [
            { header: "名称", nonEmptyCount: 1, placeholderCount: 0, blankCount: 0, totalCells: 1, widthPx: 120, textAligns: ["left"], sampleValues: ["a"] },
            { header: "CPU", nonEmptyCount: 0, placeholderCount: 0, blankCount: 1, totalCells: 1, widthPx: 80, textAligns: ["left"], sampleValues: [] },
          ],
        },
      }),
    });
    expect(blankColRes.softDiagnostics.some((d) => d.ruleId === "dom.empty-table-column")).toBe(true);
    expect(blankColRes.deterministicScore.overall).toBeLessThanOrEqual(3);
  });
});
