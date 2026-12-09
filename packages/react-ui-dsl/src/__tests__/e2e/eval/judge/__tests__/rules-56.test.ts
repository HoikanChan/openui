import { describe, expect, it } from "vitest";
import { auditInputSpec, evaluateDeterministic, type ProbeSnapshot } from "../index.ts";

function makeProbe(overrides: Partial<ProbeSnapshot> = {}): ProbeSnapshot {
  return {
    fixtureId: "test-56",
    containerRect: { width: 1200, height: 640 },
    hasRenderError: false,
    visibleText: "Device Summary\nleaf-01 online 45%",
    visibleTextLength: 36,
    textNodes: [],
    tableStats: {
      tableCount: 1,
      dataRowCount: 3,
      emptyStateCount: 0,
      emptyStateTexts: [],
    },
    mediaStats: {
      imageCount: 0,
      loadedImageCount: 0,
      brokenImageCount: 0,
      interactiveControlCount: 0,
    },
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

describe("L0 Input Spec Audit (A1-A3)", () => {
  it("A1: detects deep nesting, >10 fields, heterogeneous arrays, 3D tuples, and empty data", () => {
    const deep = { a: { b: { c: { d: { e: { f: 1 } } } } } };
    const auditDeep = auditInputSpec({ dataModel: deep });
    expect(auditDeep.degradeMode).toBe(true);
    expect(auditDeep.violations.some((v) => v.code === "input.nesting-too-deep")).toBe(true);

    const wide = { item: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`field${i}`, i])) };
    expect(auditInputSpec({ dataModel: wide }).violations.some((v) => v.code === "input.too-many-fields")).toBe(true);

    const hetero = { items: [{ name: "a", cpu: 10 }, { name: "b", cpu: "20%" }] };
    expect(auditInputSpec({ dataModel: hetero }).violations.some((v) => v.code === "input.heterogeneous-array")).toBe(true);

    const tuple3d = { samples: [[1717200000000, 12.5, 0.3]] };
    expect(auditInputSpec({ dataModel: tuple3d }).violations.some((v) => v.code === "input.tuple-over-2d")).toBe(true);

    const empty = { devices: [] };
    expect(auditInputSpec({ dataModel: empty }).isEmptyData).toBe(true);

    const clean = { devices: [{ deviceName: "leaf1", cpuUsagePercent: 45 }] };
    expect(auditInputSpec({ dataModel: clean }).compliant).toBe(true);
  });

  it("A2: detects ambiguous field names, undocumented enums, mixed units, and unitless numbers", () => {
    const audit = auditInputSpec({
      dataModel: {
        items: [
          { f1: "leaf1", status: "2", latency: 120, capacity: "1.2GB" },
          { f1: "leaf2", status: "1", latency: 85, capacity: "512MB" },
        ],
      },
    });
    expect(audit.ambiguousFields).toContain("f1");
    expect(audit.undocumentedEnumFields.some((e) => e.field === "status")).toBe(true);
    expect(audit.mixedUnitFields.some((m) => m.field === "capacity")).toBe(true);
    expect(audit.unitlessNumericFields).toContain("latency");
  });

  it("A3: detects unredacted sensitive fields and underspecified i18n", () => {
    const audit = auditInputSpec({
      dataModel: { accessToken: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc1234567890", phone: "13812345678" },
      suggestion: "请帮我国际化翻译一下",
    });
    expect(audit.violations.some((v) => v.code === "input.sensitive-data-present")).toBe(true);
    expect(audit.violations.some((v) => v.code === "input.i18n-underspecified")).toBe(true);

    const clean = auditInputSpec({
      dataModel: { accessToken: "[REDACTED]", phone: "138****1234" },
      i18nConfig: { mode: "suggestion", targetLanguage: "en", locale: "en-US" },
    });
    expect(clean.violations.some((v) => v.code === "input.sensitive-data-present")).toBe(false);
    expect(clean.violations.some((v) => v.code === "input.i18n-underspecified")).toBe(false);
  });
});

describe("B. Data Fidelity & Anti-Guessing Rules (B1-B7)", () => {
  it("B1 fidelity.sample-leak: catches 100-item array rendering only 5 rows without pagination, passes paginated", () => {
    const dataModel = {
      devices: Array.from({ length: 100 }, (_, i) => ({ deviceName: `leaf-${i}`, cpuUsagePercent: 20 + (i % 60) })),
    };
    const bad = evaluateDeterministic({
      fixtureId: "b1-bad",
      dsl: "root = Table()",
      dataModel,
      probe: makeProbe({
        visibleText: "Devices\nleaf-0 20%\nleaf-1 21%\nleaf-2 22%\nleaf-3 23%\nleaf-4 24%",
        tableStats: { tableCount: 1, dataRowCount: 5, emptyStateCount: 0, emptyStateTexts: [] },
      }),
    });
    expect(bad.shouldShortCircuit).toBe(true);
    expect(bad.diagnostics.some((d) => d.ruleId === "fidelity.sample-leak")).toBe(true);

    const good = evaluateDeterministic({
      fixtureId: "b1-good",
      dsl: "root = Table()",
      dataModel,
      probe: makeProbe({
        visibleText: "Devices 共 100 条\nleaf-0 20%\nleaf-1 21%\nleaf-2 22%\nleaf-3 23%\nleaf-4 24%",
        tableStats: { tableCount: 1, dataRowCount: 5, emptyStateCount: 0, emptyStateTexts: [], paginationTotal: 100 },
      }),
    });
    expect(good.diagnostics.some((d) => d.ruleId === "fidelity.sample-leak")).toBe(false);
  });

  it("B2 fidelity.null-to-zero: catches null coerced to 0 or literal 'null', allows dash placeholder", () => {
    const dataModel = {
      devices: [
        { deviceName: "leaf-01", cpuUsagePercent: null },
        { deviceName: "leaf-02", cpuUsagePercent: 45 },
      ],
    };
    const badZero = evaluateDeterministic({
      fixtureId: "b2-zero",
      dsl: "root = Table()",
      dataModel,
      probe: makeProbe({ visibleText: "leaf-01 0%\nleaf-02 45%" }),
    });
    expect(badZero.diagnostics.some((d) => d.ruleId === "fidelity.null-to-zero")).toBe(true);
    expect(badZero.shouldShortCircuit).toBe(true);

    const goodDash = evaluateDeterministic({
      fixtureId: "b2-dash",
      dsl: "root = Table()",
      dataModel,
      probe: makeProbe({ visibleText: "leaf-01 -\nleaf-02 45%" }),
    });
    expect(goodDash.diagnostics.some((d) => d.ruleId === "fidelity.null-to-zero")).toBe(false);
  });

  it("B3 fidelity.numeric-precision: catches 19-digit ID precision loss and 0.00042 rounded to 0.00", () => {
    const dataModel = { deviceId: "9223372036854775807", metricValue: 0.00042 };
    const bad = evaluateDeterministic({
      fixtureId: "b3-bad",
      dsl: "root = Card()",
      dataModel,
      probe: makeProbe({ visibleText: "Device ID: 9223372036854776000 | Metric: 0.00" }),
    });
    expect(bad.diagnostics.filter((d) => d.ruleId === "fidelity.numeric-precision")).toHaveLength(2);
    expect(bad.shouldShortCircuit).toBe(true);

    const good = evaluateDeterministic({
      fixtureId: "b3-good",
      dsl: "root = Card()",
      dataModel,
      probe: makeProbe({ visibleText: "Device ID: 9223372036854775807 | Metric: 0.00042" }),
    });
    expect(good.diagnostics.some((d) => d.ruleId === "fidelity.numeric-precision")).toBe(false);
    expect(good.diagnostics.some((d) => d.ruleId === "format.raw-unformatted-values")).toBe(false);
  });

  it("B4 fidelity.invented-unit-or-percent: catches invented unit 'ms' or unapproved 0.85 -> 85%", () => {
    const dataModel = { latency: 120, score: 0.85 };
    const bad = evaluateDeterministic({
      fixtureId: "b4-bad",
      dsl: "root = Card()",
      dataModel,
      probe: makeProbe({ visibleText: "Latency: 120ms | Score: 85%" }),
    });
    expect(bad.diagnostics.some((d) => d.ruleId === "fidelity.invented-unit-or-percent")).toBe(true);

    const good = evaluateDeterministic({
      fixtureId: "b4-good",
      dsl: "root = Card()",
      dataModel,
      probe: makeProbe({ visibleText: "Latency: 120 | Score: 0.85" }),
    });
    expect(good.diagnostics.some((d) => d.ruleId === "fidelity.invented-unit-or-percent")).toBe(false);
  });

  it("B5 fidelity.mixed-unit-numeric-axis: catches mixed GB/MB stripped into numeric chart series", () => {
    const dataModel = { disks: [{ name: "d1", cap: "1.2GB" }, { name: "d2", cap: "512MB" }] };
    const bad = evaluateDeterministic({
      fixtureId: "b5-bad",
      dsl: "root = BarChart()",
      dataModel,
      probe: makeProbe({
        visibleText: "Disk Capacity d1 d2",
        tableStats: { tableCount: 0, dataRowCount: 0, emptyStateCount: 0, emptyStateTexts: [] },
        charts: [{
          index: 0, renderer: "canvas", width: 500, height: 300, hasEChartsInstance: true,
          optionSummary: {
            titleText: "Disk Capacity", hasLegend: false, legendItemCount: 0, hasTooltip: true,
            axes: [{ axis: "x", type: "category", categories: ["d1", "d2"], hasExplicitNonZeroMin: false, hasFormatter: false }],
            series: [{
              index: 0, type: "bar", name: "cap", totalPoints: 2, validNumericPoints: 2, nullOrNaNPoints: 0,
              nonNumericStringSamples: [], zeroCount: 0, negativeCount: 0, distinctValueCount: 2,
              minValue: 1.2, maxValue: 512, sumValue: 513.2, sampleValues: [1.2, 512],
            }],
          },
        }],
      }),
    });
    expect(bad.shouldShortCircuit).toBe(true);
    expect(bad.diagnostics.some((d) => d.ruleId === "fidelity.mixed-unit-numeric-axis")).toBe(true);
  });

  it("B6 fidelity.empty-fabrication & B7 fidelity.sensitive-leak", () => {
    const fab = evaluateDeterministic({
      fixtureId: "b6-bad",
      dsl: "root = Table()",
      dataModel: { devices: [] },
      probe: makeProbe({ visibleText: "Mock-Router-1 online", tableStats: { tableCount: 1, dataRowCount: 3, emptyStateCount: 0, emptyStateTexts: [] } }),
    });
    expect(fab.shouldShortCircuit).toBe(true);
    expect(fab.diagnostics.some((d) => d.ruleId === "fidelity.empty-fabrication")).toBe(true);

    const leak = evaluateDeterministic({
      fixtureId: "b7-bad",
      dsl: "root = Card()",
      dataModel: { user: "alice", phone: "13812345678", password: "SuperSecretPassword1" },
      probe: makeProbe({ visibleText: "User: alice | Phone: 13812345678 | Password: SuperSecretPassword1" }),
    });
    expect(leak.shouldShortCircuit).toBe(true);
    expect(leak.diagnostics.some((d) => d.ruleId === "fidelity.sensitive-leak")).toBe(true);
  });
});

describe("C & D. Content Consistency & I18n Rules", () => {
  it("C1 content.time-range-mismatch: catches '最近三天' with August data, 15-day span, and '10月' with August data", () => {
    const staleAug = evaluateDeterministic({
      fixtureId: "c1-stale",
      dsl: "root = LineChart()",
      dataModel: { points: [{ date: "2026-08-01", v: 10 }, { date: "2026-08-02", v: 15 }, { date: "2026-08-03", v: 12 }] },
      referenceDate: "2026-12-08",
      probe: makeProbe({ visibleText: "最近三天告警趋势\n2026-08-01 10\n2026-08-02 15\n2026-08-03 12" }),
    });
    expect(staleAug.diagnostics.some((d) => d.ruleId === "content.time-range-mismatch")).toBe(true);

    const spanTooWide = evaluateDeterministic({
      fixtureId: "c1-span",
      dsl: "root = LineChart()",
      dataModel: { points: [{ date: "2026-11-24", v: 10 }, { date: "2026-12-08", v: 12 }] },
      referenceDate: "2026-12-08",
      probe: makeProbe({ visibleText: "近3天流量趋势\n2026-11-24 10\n2026-12-08 12" }),
    });
    expect(spanTooWide.diagnostics.some((d) => d.ruleId === "content.time-range-mismatch")).toBe(true);

    const wrongMonth = evaluateDeterministic({
      fixtureId: "c1-month",
      dsl: "root = LineChart()",
      dataModel: { points: [{ date: "2026-08-05", v: 10 }, { date: "2026-08-06", v: 12 }] },
      probe: makeProbe({ visibleText: "10月数据报表\n2026-08-05 10\n2026-08-06 12" }),
    });
    expect(wrongMonth.diagnostics.some((d) => d.ruleId === "content.time-range-mismatch")).toBe(true);

    const validRecent = evaluateDeterministic({
      fixtureId: "c1-valid",
      dsl: "root = LineChart()",
      dataModel: { points: [{ date: "2026-12-06", v: 10 }, { date: "2026-12-07", v: 15 }, { date: "2026-12-08", v: 12 }] },
      referenceDate: "2026-12-08",
      probe: makeProbe({ visibleText: "最近三天告警趋势\n2026-12-06 10\n2026-12-07 15\n2026-12-08 12" }),
    });
    expect(validRecent.diagnostics.some((d) => d.ruleId === "content.time-range-mismatch")).toBe(false);
  });

  it("C2 content.count-or-topn-mismatch: catches unsorted Top 5 bar chart and summary vs table count mismatch", () => {
    const unsorted = evaluateDeterministic({
      fixtureId: "c2-topn",
      dsl: "root = BarChart()",
      dataModel: { items: [{ name: "A", v: 40 }, { name: "B", v: 90 }, { name: "C", v: 55 }] },
      probe: makeProbe({
        visibleText: "CPU Top 5 设备排行 A B C",
        charts: [{
          index: 0, renderer: "canvas", width: 500, height: 300, hasEChartsInstance: true,
          optionSummary: {
            titleText: "CPU Top 5", hasLegend: false, legendItemCount: 0, hasTooltip: true,
            axes: [{ axis: "x", type: "category", categories: ["A", "B", "C"], hasExplicitNonZeroMin: false, hasFormatter: false }],
            series: [{
              index: 0, type: "bar", name: "CPU", totalPoints: 3, validNumericPoints: 3, nullOrNaNPoints: 0,
              nonNumericStringSamples: [], zeroCount: 0, negativeCount: 0, distinctValueCount: 3,
              minValue: 40, maxValue: 90, sumValue: 185, sampleValues: [40, 90, 55],
            }],
          },
        }],
      }),
    });
    expect(unsorted.diagnostics.some((d) => d.ruleId === "content.count-or-topn-mismatch")).toBe(true);

    const countMismatch = evaluateDeterministic({
      fixtureId: "c2-count",
      dsl: "root = Dashboard()",
      dataModel: { alarms: [{ id: "a1" }, { id: "a2" }] },
      probe: makeProbe({
        visibleText: "总告警 128 条\na1\na2",
        tableStats: { tableCount: 1, dataRowCount: 2, emptyStateCount: 0, emptyStateTexts: [] },
      }),
    });
    expect(countMismatch.diagnostics.some((d) => d.ruleId === "content.count-or-topn-mismatch")).toBe(true);
  });

  it("D1-D4 i18n rules: catches mutated tech IDs, Chinese leak in en-US, rewritten prelocalized values, and malformed/drifted timestamps", () => {
    const techMut = evaluateDeterministic({
      fixtureId: "d1",
      dsl: "root = Table()",
      dataModel: { rows: [{ ip: "10.1.1.1", port: "GE0/0/1", proto: "OSPF" }] },
      probe: makeProbe({ visibleText: "设备接口 开放最短路径优先 千兆口一" }),
    });
    expect(techMut.diagnostics.some((d) => d.ruleId === "i18n.tech-id-mutated")).toBe(true);

    const langMix = evaluateDeterministic({
      fixtureId: "d2",
      dsl: "root = Table()",
      dataModel: { devices: [{ name: "leaf-01", status: "Online" }] },
      i18nConfig: { mode: "suggestion", targetLanguage: "en", locale: "en-US" },
      probe: makeProbe({ visibleText: "设备列表\n设备名称 状态\nleaf-01 Online" }),
    });
    expect(langMix.diagnostics.some((d) => d.ruleId === "i18n.ui-language-mismatch")).toBe(true);

    const preloc = evaluateDeterministic({
      fixtureId: "d3",
      dsl: "root = Table()",
      dataModel: { devices: [{ name: "Core-Switch", status: "Operational", region: "East-DC" }] },
      i18nConfig: { mode: "prelocalized", targetLanguage: "en", locale: "en-US" },
      probe: makeProbe({ visibleText: "核心交换机 运行中 华东机房" }),
    });
    expect(preloc.diagnostics.some((d) => d.ruleId === "i18n.prelocalized-rewritten")).toBe(true);

    const badTick = evaluateDeterministic({
      fixtureId: "d4",
      dsl: "root = LineChart()",
      dataModel: { points: [{ t: 1761523200000, v: 40 }] },
      i18nConfig: { locale: "en-US" },
      probe: makeProbe({
        visibleText: "2025-10-26 40",
        charts: [{
          index: 0, renderer: "canvas", width: 500, height: 300, hasEChartsInstance: true,
          zrStats: { displayCount: 10, dataGraphicCount: 5, renderedAxisTicks: ["08:00:00 005"], textBoxes: [] },
        }],
      }),
    });
    expect(badTick.diagnostics.filter((d) => d.ruleId === "i18n.timestamp-drift").length).toBeGreaterThanOrEqual(2);
  });
});

describe("E & G. Extended Chart, Layout & Boundary Rules", () => {
  it("detects empty table column, line symbols without path, extreme outlier, mixed scale, overcrowded chart, time gap, similar colors, and layout anomalies", () => {
    const res = evaluateDeterministic({
      fixtureId: "eg-suite",
      dsl: "root = Dashboard()",
      dataModel: { items: [{ a: 1, b: 2 }] },
      registeredActions: ["view-detail"],
      probe: makeProbe({
        visibleText: 'Overview {"ip":"1.1.1.1"} a b',
        tableStats: {
          tableCount: 1,
          dataRowCount: 3,
          emptyStateCount: 0,
          emptyStateTexts: [],
          columns: [
            { header: "DevicePair", nonEmptyCount: 0, totalCells: 3, widthPx: 120, textAligns: ["left"], sampleValues: [] },
            { header: "CPU", nonEmptyCount: 3, totalCells: 3, widthPx: 80, textAligns: ["left"], sampleValues: ["12", "45", "88"] },
            { header: "Mem", nonEmptyCount: 3, totalCells: 3, widthPx: 80, textAligns: ["right"], sampleValues: ["30", "60", "90"] },
          ],
        },
        lowContrastSamples: [{ text: "Muted label", contrastRatio: 1.8, color: "rgb(200,200,200)", backgroundColor: "rgb(255,255,255)" }],
        truncatedTexts: [
          { text: "node-prod-shanghai-01", hasTitleAttr: false, widthPx: 80, scrollWidthPx: 180 },
          { text: "node-prod-shanghai-02", hasTitleAttr: false, widthPx: 80, scrollWidthPx: 180 },
        ],
        layoutAnomalies: {
          orphanGridRows: 1,
          maxSiblingHeightRatio: 4.2,
          emptyCardShellCount: 1,
          duplicateBlockTexts: ["Repeated summary card text content here"],
          overloadedCardFieldCounts: [14],
          squishedTableColumns: [{ header: "CPU", widthPx: 26, avgLineCount: 4 }],
          unregisteredFragments: ["<GanttChart data={x} />"],
          actionButtonTexts: ["删除"],
        },
        charts: [{
          index: 0, renderer: "canvas", width: 400, height: 260, hasEChartsInstance: true,
          zrStats: { displayCount: 20, dataGraphicCount: 6, lineGraphicCount: 0, symbolGraphicCount: 5, textBoxes: [] },
          optionSummary: {
            hasLegend: false, legendItemCount: 0, hasTooltip: true,
            axes: [{
              axis: "x", type: "category",
              categories: ["2026-01-01", "2026-01-02", "2026-01-03", "2026-01-20"],
              hasExplicitNonZeroMin: false, hasFormatter: false,
            }],
            series: [
              {
                index: 0, type: "line", color: "#3b82f6", yAxisIndex: 0,
                totalPoints: 4, validNumericPoints: 4, nullOrNaNPoints: 0, nonNumericStringSamples: [],
                zeroCount: 0, negativeCount: 0, distinctValueCount: 4,
                minValue: 5, maxValue: 100000, sumValue: 100020, sampleValues: [5, 8, 7, 100000],
              },
              {
                index: 1, type: "line", color: "#4186f2", yAxisIndex: 0,
                totalPoints: 4, validNumericPoints: 4, nullOrNaNPoints: 0, nonNumericStringSamples: [],
                zeroCount: 0, negativeCount: 0, distinctValueCount: 4,
                minValue: 10, maxValue: 60, sumValue: 140, sampleValues: [10, 30, 40, 60],
              },
            ],
          },
        }],
      }),
    });

    const ids = new Set(res.diagnostics.map((d) => d.ruleId));
    expect(ids.has("dom.empty-table-column")).toBe(true);
    expect(ids.has("geom.low-contrast")).toBe(true);
    expect(ids.has("geom.table-column-squished")).toBe(true);
    expect(ids.has("geom.orphan-or-asymmetric-layout")).toBe(true);
    expect(ids.has("geom.truncated-without-tooltip")).toBe(true);
    expect(ids.has("geom.overloaded-card")).toBe(true);
    expect(ids.has("geom.numeric-alignment-inconsistent")).toBe(true);
    expect(ids.has("geom.ghost-or-duplicate-block")).toBe(true);
    expect(ids.has("boundary.unregistered-or-fake-action")).toBe(true);
    expect(ids.has("fidelity.serialized-object-leak")).toBe(true);
    expect(ids.has("fidelity.extreme-outlier-crush")).toBe(true);
    expect(ids.has("echarts.line-symbols-without-path")).toBe(true);
    expect(ids.has("chart.missing-semantic-labels")).toBe(true);
    expect(ids.has("chart.mixed-scale-single-axis")).toBe(true);
    expect(ids.has("chart.timeseries-gap-flattened")).toBe(true);
    expect(ids.has("chart.indistinguishable-series-colors")).toBe(true);
  });
});
