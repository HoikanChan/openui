import type {
  ChartProbeData,
  EvalContext,
  EvalDiagnostic,
  EvalRule,
  RectBox,
  TextBox,
} from "../types.ts";

// ── Geometry helpers ─────────────────────────────────────────────────────────

export function rectIntersectionArea(a: RectBox, b: RectBox): number {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);
  if (x2 <= x1 || y2 <= y1) return 0;
  return (x2 - x1) * (y2 - y1);
}

export interface OverlapPair {
  a: TextBox;
  b: TextBox;
  overlapRatio: number;
}

export function detectTextOverlaps(boxes: TextBox[], minOverlapRatio = 0.18): OverlapPair[] {
  const valid = boxes.filter(
    (b) => b.width >= 4 && b.height >= 4 && b.text.trim().length > 0,
  );
  const pairs: OverlapPair[] = [];
  const cap = Math.min(valid.length, 160);

  for (let i = 0; i < cap; i++) {
    const a = valid[i]!;
    const areaA = a.width * a.height;
    for (let j = i + 1; j < cap; j++) {
      const b = valid[j]!;
      if (
        a.x + a.width - 2 <= b.x ||
        b.x + b.width - 2 <= a.x ||
        a.y + a.height - 2 <= b.y ||
        b.y + b.height - 2 <= a.y
      ) {
        continue;
      }
      const interW = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
      const interH = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
      if (interW <= 0 || interH <= 0) continue;
      const inter = interW * interH;
      const minArea = Math.min(areaA, b.width * b.height);
      const ratio = minArea > 0 ? inter / minArea : 0;
      const isCrossOverlap = interW >= 14 && interH >= 14 && ratio >= 0.12;
      if (ratio >= minOverlapRatio || isCrossOverlap) {
        pairs.push({ a, b, overlapRatio: Number(ratio.toFixed(2)) });
      }
    }
  }
  return pairs;
}

export function detectTextClipping(
  boxes: TextBox[],
  bounds: { width: number; height: number },
  tolerancePx = 3,
): TextBox[] {
  if (bounds.width <= 0 || bounds.height <= 0) return [];
  const clipped: TextBox[] = [];
  for (const box of boxes) {
    if (box.width < 4 || box.height < 4 || !box.text.trim()) continue;
    const outLeft = box.x < -tolerancePx;
    const outTop = box.y < -tolerancePx;
    const outRight = box.x + box.width > bounds.width + tolerancePx;
    const outBottom = box.y + box.height > bounds.height + tolerancePx;
    if (outLeft || outTop || outRight || outBottom) {
      clipped.push(box);
    }
  }
  return clipped;
}

// ── Data surface coverage helpers ────────────────────────────────────────────

interface SalientToken {
  raw: string;
  kind: "string" | "number";
  numeric?: number;
}

const IGNORED_META_KEYS = new Set([
  "status",
  "code",
  "message",
  "msg",
  "ok",
  "success",
  "page",
  "pageSize",
  "totalPages",
  "hasMore",
  "nextCursor",
  "cursor",
  "timestamp",
  "createdAt",
  "updatedAt",
]);

export function extractSalientDataTokens(dataModel: Record<string, unknown>): SalientToken[] {
  const seen = new Set<string>();
  const tokens: SalientToken[] = [];

  function walk(val: unknown, key: string, depth: number): void {
    if (depth > 5 || tokens.length >= 60 || val === null || val === undefined) return;
    if (typeof val === "string") {
      const s = val.trim();
      if (s.length < 2 || s.length > 60) return;
      if (IGNORED_META_KEYS.has(key)) return;
      if (/^https?:\/\//i.test(s) || /^#[0-9a-f]{3,8}$/i.test(s)) return;
      if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s)) return;
      if (/^(true|false|null|undefined|ok|success|error|warning|info)$/i.test(s)) return;
      const norm = s.toLowerCase();
      if (!seen.has(norm)) {
        seen.add(norm);
        tokens.push({ raw: s, kind: "string" });
      }
      return;
    }
    if (typeof val === "number" && Number.isFinite(val)) {
      if (IGNORED_META_KEYS.has(key)) return;
      if (val >= 1_500_000_000 && val <= 2_000_000_000_000) return;
      if (Math.abs(val) <= 2 && Number.isInteger(val)) return;
      const k = `num:${val}`;
      if (!seen.has(k)) {
        seen.add(k);
        tokens.push({ raw: String(val), kind: "number", numeric: val });
      }
      return;
    }
    if (Array.isArray(val)) {
      const step = Math.max(1, Math.floor(val.length / 8));
      for (let i = 0; i < val.length && tokens.length < 60; i += step) {
        walk(val[i], key, depth + 1);
      }
      return;
    }
    if (typeof val === "object") {
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        walk(v, k, depth + 1);
      }
    }
  }

  walk(dataModel, "", 0);
  return tokens;
}

export function getChartTextBoxes(chart: ChartProbeData): TextBox[] {
  if (chart.zrStats && chart.zrStats.textBoxes.length > 0) return chart.zrStats.textBoxes;
  if (chart.svgStats && chart.svgStats.textBoxes.length > 0) return chart.svgStats.textBoxes;
  return [];
}

export function collectRenderedSurfaceCorpus(ctx: EvalContext): {
  textLower: string;
  textRaw: string;
  chartNumbers: number[];
} {
  const parts: string[] = [ctx.probe.visibleText];
  const chartNumbers: number[] = [];

  for (const chart of ctx.probe.charts) {
    if (chart.ariaLabel) parts.push(chart.ariaLabel);
    if (chart.optionSummary) {
      if (chart.optionSummary.titleText) parts.push(chart.optionSummary.titleText);
      for (const axis of chart.optionSummary.axes) {
        parts.push(...axis.categories);
      }
      for (const s of chart.optionSummary.series) {
        if (s.name) parts.push(s.name);
        for (const v of s.sampleValues) {
          if (typeof v === "number" && Number.isFinite(v)) {
            chartNumbers.push(v);
            parts.push(String(v));
          } else if (typeof v === "string") {
            parts.push(v);
          }
        }
      }
    }
    if (chart.zrStats) {
      parts.push(...chart.zrStats.textBoxes.map((t) => t.text));
      if (chart.zrStats.renderedAxisTicks) {
        parts.push(...chart.zrStats.renderedAxisTicks);
      }
    }
    if (chart.svgStats) {
      parts.push(...chart.svgStats.textBoxes.map((t) => t.text));
    }
  }

  const textRaw = parts.join(" \n ");
  return {
    textRaw,
    textLower: textRaw.toLowerCase(),
    chartNumbers,
  };
}

function matchNumericInCorpus(num: number, textLower: string, chartNumbers: number[]): boolean {
  for (const cn of chartNumbers) {
    if (Math.abs(cn - num) <= Math.max(1e-4, Math.abs(num) * 0.005)) return true;
    if (num > 0 && num <= 1 && Math.abs(cn - num * 100) <= 0.5) return true;
  }
  const intStr = Math.round(num).toString();
  if (textLower.includes(String(num).toLowerCase())) return true;
  if (intStr.length >= 2 && textLower.includes(intStr)) return true;
  const commaStr = Math.round(num).toLocaleString("en-US");
  if (commaStr.length >= 4 && textLower.includes(commaStr.toLowerCase())) return true;
  if (num > 0 && num <= 1) {
    const pct1 = (num * 100).toFixed(1);
    const pct0 = Math.round(num * 100).toString();
    if (textLower.includes(`${pct1}%`) || textLower.includes(`${pct0}%`)) return true;
  }
  if (Math.abs(num) >= 1000) {
    for (const div of [1000, 1024, 1e6, 1024 ** 2, 1e9, 1024 ** 3]) {
      const scaled = num / div;
      if (scaled >= 0.5 && scaled < 1000) {
        const s1 = scaled.toFixed(1);
        const s0 = Math.round(scaled).toString();
        if (textLower.includes(s1) || (s0.length >= 2 && textLower.includes(s0))) return true;
      }
    }
  }
  return false;
}

export function computeDataCoverage(ctx: EvalContext): {
  ratio: number | null;
  matchedCount: number;
  totalCount: number;
  missingSamples: string[];
} {
  const tokens = extractSalientDataTokens(ctx.dataModel);
  if (tokens.length === 0) {
    return { ratio: null, matchedCount: 0, totalCount: 0, missingSamples: [] };
  }
  const { textLower, chartNumbers } = collectRenderedSurfaceCorpus(ctx);
  let matched = 0;
  const missingSamples: string[] = [];

  for (const tok of tokens) {
    const hit =
      tok.kind === "string"
        ? textLower.includes(tok.raw.toLowerCase())
        : matchNumericInCorpus(tok.numeric!, textLower, chartNumbers);
    if (hit) {
      matched++;
    } else if (missingSamples.length < 6) {
      missingSamples.push(tok.raw);
    }
  }

  return {
    ratio: matched / tokens.length,
    matchedCount: matched,
    totalCount: tokens.length,
    missingSamples,
  };
}

export function hasAnyNonEmptyChartVisual(charts: ChartProbeData[]): boolean {
  return charts.some((c) => {
    if (c.optionSummary && c.optionSummary.series.some((s) => s.validNumericPoints > 0 || s.totalPoints > 0)) {
      return true;
    }
    if (c.zrStats && c.zrStats.dataGraphicCount > 0) return true;
    if (c.svgStats && c.svgStats.graphicCount > 0) return true;
    if (c.canvasStats && c.canvasStats.nonEmptyPixelRatio >= 0.005) return true;
    return false;
  });
}

// ── DOM, Format, ECharts & Geometry Rules ────────────────────────────────────

export const DOM_GEOM_RULES: EvalRule[] = [
  {
    id: "dom.render-error",
    source: "dom",
    description: "Explicit render error banner, uncaught pageerror, or collapsed preview container (<20px).",
    specRefs: ["EX-03", "EX-04"],
    evaluate: ({ probe }) => {
      const diags: EvalDiagnostic[] = [];
      if (probe.hasRenderError) {
        diags.push({
          ruleId: "dom.render-error",
          source: "dom",
          severity: "hard",
          dimension: "data_accuracy",
          message: `页面渲染报错：${probe.renderErrorText || "显示错误提示条"}`,
          evidence: { renderErrorText: probe.renderErrorText },
          effect: { shortCircuit: "crash" },
        });
      }
      if (probe.containerRect.width < 20 || probe.containerRect.height < 20) {
        diags.push({
          ruleId: "dom.render-error",
          source: "dom",
          severity: "hard",
          dimension: "visual_layout",
          visualTag: "clipped",
          message: `渲染容器尺寸塌陷（${Math.round(probe.containerRect.width)}x${Math.round(probe.containerRect.height)}px）`,
          evidence: { containerRect: probe.containerRect },
          effect: { shortCircuit: "crash" },
        });
      }
      if (probe.pageErrors.length > 0) {
        diags.push({
          ruleId: "dom.render-error",
          source: "console",
          severity: "hard",
          dimension: "data_accuracy",
          message: `页面运行时抛出未捕获异常：${probe.pageErrors.slice(0, 2).join(" | ")}`,
          evidence: { pageErrors: probe.pageErrors.slice(0, 5) },
          effect: { shortCircuit: "crash" },
        });
      }
      return diags;
    },
  },

  {
    id: "dom.blank-render",
    source: "dom",
    description: "Rendered container has no visible text, no loaded media/interactive controls, and no non-empty chart/visual content.",
    specRefs: ["EX-07"],
    evaluate: ({ probe }) => {
      if (probe.hasRenderError) return [];
      const hasText = probe.visibleTextLength >= 2;
      const hasChart = hasAnyNonEmptyChartVisual(probe.charts);
      const hasMediaOrControls =
        (probe.mediaStats?.imageCount ?? 0) > 0 ||
        (probe.mediaStats?.interactiveControlCount ?? 0) > 0;
      if (!hasText && !hasChart && !hasMediaOrControls) {
        return [
          {
            ruleId: "dom.blank-render",
            source: "dom",
            severity: "hard",
            dimension: "data_accuracy",
            visualTag: "whitespace-imbalance",
            message: "页面完全白屏（无可见文本、控件或图表图形）",
            evidence: {
              visibleTextLength: probe.visibleTextLength,
              chartCount: probe.charts.length,
              mediaStats: probe.mediaStats,
            },
            effect: { shortCircuit: "crash" },
          },
        ];
      }
      return [];
    },
  },

  {
    id: "dom.broken-image",
    source: "dom",
    description: "Detects rendered <img> elements that failed to load (naturalWidth === 0).",
    evaluate: ({ probe }) => {
      const broken = probe.mediaStats?.brokenImageCount ?? 0;
      if (broken <= 0) return [];
      return [
        {
          ruleId: "dom.broken-image",
          source: "dom",
          severity: "soft",
          dimension: "visual_layout",
          message: `${broken} 张图片加载失败（破图）`,
          evidence: { brokenImageCount: broken, totalImages: probe.mediaStats?.imageCount },
        },
      ];
    },
  },

  {
    id: "dom.empty-state-with-data",
    source: "dom",
    description: "Data model has salient values, yet the rendered view shows an empty-state placeholder without data rows or chart content.",
    specRefs: ["EX-07"],
    evaluate: (ctx) => {
      const { probe, dataModel } = ctx;
      const tokens = extractSalientDataTokens(dataModel);
      if (tokens.length === 0) return [];

      const emptySubTables = (probe.tableStats.tables ?? []).filter((t) => t.hasEmptyState && t.dataRowCount === 0);
      const hasEmptyTable =
        probe.tableStats.tableCount > 0 &&
        ((probe.tableStats.dataRowCount === 0 &&
          (probe.tableStats.emptyStateCount > 0 || probe.emptyIndicatorTexts.length > 0)) ||
          emptySubTables.length > 0);

      const hasStandaloneEmptyState =
        probe.emptyIndicatorTexts.length > 0 &&
        probe.tableStats.dataRowCount === 0 &&
        !hasAnyNonEmptyChartVisual(probe.charts);

      if (hasEmptyTable || hasStandaloneEmptyState) {
        const isPartialEmptySubTable = emptySubTables.length > 0 && probe.tableStats.dataRowCount > 0;
        const emptyHeaders = emptySubTables[0]?.headers?.slice(0, 4).join("/");
        return [
          {
            ruleId: "dom.empty-state-with-data",
            source: "dom",
            severity: "hard",
            dimension: "data_accuracy",
            message: isPartialEmptySubTable
              ? `页面存在空表格（表 #${emptySubTables[0]!.index + 1}${emptyHeaders ? ` [${emptyHeaders}]` : ""} 显示空态 No data），而源数据模型包含非空数据`
              : `源数据包含 ${tokens.length} 项非空业务值，但页面渲染为空态（${probe.emptyIndicatorTexts.slice(0, 3).join(", ") || "空表格"}）`,
            evidence: {
              emptyIndicators: probe.emptyIndicatorTexts.slice(0, 5),
              tableStats: probe.tableStats,
              salientDataTokens: tokens.length,
            },
            effect: { shortCircuit: "missing-data", capDimensions: { data_accuracy: 0 }, capOverall: 1 },
          },
        ];
      }
      return [];
    },
  },

  {
    id: "dom.data-surface-coverage",
    source: "dom",
    description: "Measures whether actual dataModel values appear in the rendered DOM/charts.",
    specRefs: ["I-05"],
    evaluate: (ctx) => {
      const cov = computeDataCoverage(ctx);
      if (cov.ratio === null || cov.totalCount < 3) return [];

      const hasOpaquePaintedCanvas = ctx.probe.charts.some(
        (c) =>
          !c.hasEChartsInstance &&
          c.renderer === "canvas" &&
          (!c.svgStats || c.svgStats.textBoxes.length === 0) &&
          (c.canvasStats?.nonEmptyPixelRatio ?? 0) >= 0.005,
      );
      if (hasOpaquePaintedCanvas) return [];

      if (cov.matchedCount === 0 && cov.totalCount >= 4) {
        return [
          {
            ruleId: "dom.data-surface-coverage",
            source: "dom",
            severity: "hard",
            dimension: "data_accuracy",
            message: `源数据 0/${cov.totalCount} 项关键值出现在页面上（如缺失 ${cov.missingSamples.slice(0, 4).join(", ")}）`,
            evidence: cov,
            effect: { shortCircuit: "missing-data", capDimensions: { data_accuracy: 0 }, capOverall: 1 },
          },
        ];
      }
      if (cov.ratio < 0.35 && cov.totalCount >= 5) {
        const hasExplicitSummaryOrPaging =
          (ctx.probe.tableStats.paginationTotal != null && ctx.probe.tableStats.paginationTotal > 0) ||
          /\bTop\s*\d+\b|前\s*\d+\s*(?:名|台|条)|共\s*\d+\s*(?:条|台|个)|仅展示前|showing\s+\d+\s+of/i.test(
            ctx.probe.visibleText,
          );
        if (hasExplicitSummaryOrPaging && cov.matchedCount >= 2) return [];
        return [
          {
            ruleId: "dom.data-surface-coverage",
            source: "dom",
            severity: "soft",
            dimension: "data_accuracy",
            message: `页面数据覆盖率偏低：仅展示 ${cov.matchedCount}/${cov.totalCount}（${Math.round(cov.ratio * 100)}%，如缺失 ${cov.missingSamples.slice(0, 4).join(", ")}）`,
            evidence: cov,
          },
        ];
      }
      return [];
    },
  },

  {
    id: "dom.error-or-placeholder-tokens",
    source: "dom",
    description: "Detects literal 'NaN', 'undefined', '[object Object]', or 'Invalid Date' rendered to users.",
    specRefs: ["T-05", "T-07"],
    evaluate: ({ probe }) => {
      const corpusParts = [probe.visibleText];
      for (const chart of probe.charts) {
        corpusParts.push(...getChartTextBoxes(chart).map((t) => t.text));
      }
      const corpus = corpusParts.join("\n");
      const badMatches: string[] = [];
      const patterns: Array<[string, RegExp]> = [
        ["NaN", /(?:^|[\s:(\[,|])NaN(?:$|[\s%),|\]])/],
        ["undefined", /\bundefined\b/],
        ["[object Object]", /\[object Object\]/],
        ["Invalid Date", /\bInvalid Date\b/i],
      ];
      for (const [label, re] of patterns) {
        if (re.test(corpus)) badMatches.push(label);
      }
      if (badMatches.length === 0) return [];
      return [
        {
          ruleId: "dom.error-or-placeholder-tokens",
          source: "dom",
          severity: "soft",
          dimension: "data_accuracy",
          message: `页面暴露程序错误字面量：${badMatches.join("、")}`,
          evidence: { tokens: badMatches },
          effect: { capDimensions: { data_accuracy: 0 }, capOverall: 2 },
        },
      ];
    },
  },

  {
    id: "format.raw-unformatted-values",
    source: "dom",
    description: "Detects raw 13-digit timestamps, unformatted ISO-Z strings, raw >5-decimal floats, malformed percentages, or raw huge byte integers.",
    specRefs: ["T-07"],
    evaluate: ({ probe, dataModel }) => {
      const corpusParts = [probe.visibleText];
      for (const chart of probe.charts) {
        corpusParts.push(...getChartTextBoxes(chart).map((t) => t.text));
        if (chart.optionSummary) {
          for (const a of chart.optionSummary.axes) corpusParts.push(...a.categories);
        }
      }
      const corpus = corpusParts.join(" ");
      const issues: string[] = [];

      // Exclude legitimate string-encoded long integer IDs from dataModel (T-09 fidelity)
      const stringLongIds = new Set<string>();
      const collectStringIds = (val: unknown, depth: number): void => {
        if (depth > 5 || !val) return;
        if (typeof val === "string" && /^\d{10,22}$/.test(val.trim())) {
          stringLongIds.add(val.trim());
          return;
        }
        if (Array.isArray(val)) {
          for (const item of val.slice(0, 30)) collectStringIds(item, depth + 1);
          return;
        }
        if (typeof val === "object") {
          for (const v of Object.values(val as Record<string, unknown>)) collectStringIds(v, depth + 1);
        }
      };
      collectStringIds(dataModel, 0);

      const rawEpoch = corpus.match(/\b1[6789]\d{11}\b/g);
      if (rawEpoch && rawEpoch.length > 0) {
        issues.push(`raw 13-digit epoch timestamp (${rawEpoch[0]})`);
      }

      const rawIso = corpus.match(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/g);
      if (rawIso && rawIso.length > 0) {
        issues.push(`unformatted ISO-8601 UTC string (${rawIso[0]})`);
      }

      // Skip small significant decimals like 0.00042 (T-10 precision fidelity); flag >=6 decimals or integer>=1 with >=5 decimals
      const longFloat = corpus
        .match(/\b\d+\.\d{5,}\b/g)
        ?.filter((m) => !/^0\.0{2,4}[1-9]\d{0,2}$/.test(m));
      if (longFloat && longFloat.length > 0) {
        issues.push(`unrounded long decimal (${longFloat[0]})`);
      }

      const hugeRawInt = corpus
        .match(/\b\d{10,}\b/g)
        ?.filter((s) => !/^1[6789]\d{11}$/.test(s) && !stringLongIds.has(s));
      if (hugeRawInt && hugeRawInt.length > 0) {
        issues.push(`unformatted large integer/bytes (${hugeRawInt[0]})`);
      }

      const badPct = corpus.match(/\b\d{1,3},\d{3}(?:\.\d+)?%/g);
      if (badPct && badPct.length > 0) {
        issues.push(`malformed percentage with thousands separator (${badPct[0]})`);
      }

      const doublePct = corpus.match(/\b\d+(?:\.\d+)?%%/g);
      if (doublePct && doublePct.length > 0) {
        issues.push(`double percent sign (${doublePct[0]})`);
      }

      if (issues.length === 0) return [];
      const hasRawEpoch = Boolean(rawEpoch && rawEpoch.length > 0);
      return [
        {
          ruleId: "format.raw-unformatted-values",
          source: "dom",
          severity: hasRawEpoch ? "soft" : "info",
          dimension: "data_accuracy",
          message: `页面存在未格式化的原始值：${issues.join("；")}`,
          evidence: { issues },
          ...(hasRawEpoch ? { effect: { capDimensions: { data_accuracy: 1 }, capOverall: 4 } } : {}),
        },
      ];
    },
  },

  {
    id: "echarts.empty-or-blank-chart",
    source: "echarts",
    description: "Detects ECharts instances with empty series, zero valid data points, or blank canvas.",
    specRefs: ["UI-02", "C-07"],
    evaluate: ({ probe }) => {
      const diags: EvalDiagnostic[] = [];
      for (const chart of probe.charts) {
        if (chart.optionSummary) {
          const { series } = chart.optionSummary;
          if (series.length === 0) {
            diags.push({
              ruleId: "echarts.empty-or-blank-chart",
              source: "echarts",
              severity: "hard",
              dimension: "data_accuracy",
              message: `图表 #${chart.index + 1} 未配置任何数据序列（0 series）`,
              evidence: { chartIndex: chart.index },
              effect: { shortCircuit: "missing-data", capDimensions: { data_accuracy: 0 }, capOverall: 1 },
            });
            continue;
          }
          const totalValid = series.reduce((sum, s) => sum + s.validNumericPoints, 0);
          const totalDeclared = series.reduce((sum, s) => sum + s.totalPoints, 0);
          if (totalValid === 0) {
            diags.push({
              ruleId: "echarts.empty-or-blank-chart",
              source: "echarts",
              severity: "hard",
              dimension: "data_accuracy",
              message: `图表 #${chart.index + 1} 无任何有效数值点（0/${totalDeclared}），画布为空`,
              evidence: {
                chartIndex: chart.index,
                seriesCount: series.length,
                totalDeclared,
                nonNumericSamples: series.flatMap((s) => s.nonNumericStringSamples).slice(0, 5),
              },
              effect: { shortCircuit: "missing-data", capDimensions: { data_accuracy: 0 }, capOverall: 1 },
            });
            continue;
          }
        }
        if (
          chart.canvasStats &&
          chart.canvasStats.sampledPixels > 0 &&
          chart.canvasStats.nonEmptyPixelRatio < 0.002
        ) {
          diags.push({
            ruleId: "echarts.empty-or-blank-chart",
            source: "echarts",
            severity: "hard",
            dimension: "data_accuracy",
            message: `图表 #${chart.index + 1} 画布视觉完全空白（非空像素占比 ${(chart.canvasStats.nonEmptyPixelRatio * 100).toFixed(3)}%）`,
            evidence: { chartIndex: chart.index, canvasStats: chart.canvasStats },
            effect: { shortCircuit: "missing-data", capDimensions: { data_accuracy: 0 }, capOverall: 1 },
          });
        }
      }
      return diags;
    },
  },

  {
    id: "echarts.non-numeric-dirty-values",
    source: "echarts",
    description: "Detects string values with units (e.g. '85%', '$120') passed into numeric ECharts series that silently turn into NaN.",
    specRefs: ["T-01", "T-02"],
    evaluate: ({ probe }) => {
      const diags: EvalDiagnostic[] = [];
      for (const chart of probe.charts) {
        if (!chart.optionSummary) continue;
        const badSamples = chart.optionSummary.series.flatMap((s) => s.nonNumericStringSamples);
        if (badSamples.length > 0) {
          diags.push({
            ruleId: "echarts.non-numeric-dirty-values",
            source: "echarts",
            severity: "hard",
            dimension: "data_accuracy",
            message: `图表 #${chart.index + 1} 序列传入带单位/非数字脏字符串（${badSamples.slice(0, 4).join(", ")}），无法正常绘图`,
            evidence: { chartIndex: chart.index, badSamples: badSamples.slice(0, 6) },
            effect: { shortCircuit: "dirty-chart", capDimensions: { data_accuracy: 0 }, capOverall: 1 },
          });
        }
      }
      return diags;
    },
  },

  {
    id: "echarts.axis-series-length-mismatch",
    source: "echarts",
    description: "Detects length mismatch between category axis labels and series data points.",
    evaluate: ({ probe }) => {
      const diags: EvalDiagnostic[] = [];
      for (const chart of probe.charts) {
        if (!chart.optionSummary) continue;
        const catAxis = chart.optionSummary.axes.find(
          (a) => a.type === "category" && a.categories.length > 0,
        );
        if (!catAxis) continue;
        const expectedCatLen = catAxis.categoryCount ?? catAxis.categories.length;
        for (const s of chart.optionSummary.series) {
          if (s.type !== "line" && s.type !== "bar") continue;
          if (s.totalPoints > 0 && s.totalPoints !== expectedCatLen) {
            const severeDrop = s.totalPoints < expectedCatLen;
            diags.push({
              ruleId: "echarts.axis-series-length-mismatch",
              source: "echarts",
              severity: "soft",
              dimension: "data_accuracy",
              message: `图表 #${chart.index + 1} 序列 "${s.name ?? s.index}" 仅渲染 ${s.totalPoints} 个点，与类目轴 ${expectedCatLen} 项数量不匹配（数据严重残缺）`,
              evidence: {
                chartIndex: chart.index,
                seriesPoints: s.totalPoints,
                categoryCount: expectedCatLen,
              },
              effect: severeDrop
                ? { capDimensions: { data_accuracy: 0 }, capOverall: 2 }
                : { capDimensions: { data_accuracy: 1 }, capOverall: 3 },
            });
          }
        }
      }
      return diags;
    },
  },

  {
    id: "geom.chart-text-overlap",
    source: "geometry",
    description: "VisEval/ECharts bounding-box collision check across ZRender/SVG chart text elements.",
    specRefs: ["UI-04"],
    evaluate: ({ probe }) => {
      const diags: EvalDiagnostic[] = [];
      for (const chart of probe.charts) {
        const boxes = getChartTextBoxes(chart);
        if (boxes.length < 2) continue;
        const pairs = detectTextOverlaps(boxes, 0.28);
        if (pairs.length > 0) {
          diags.push({
            ruleId: "geom.chart-text-overlap",
            source: "geometry",
            severity: "soft",
            dimension: "visual_layout",
            visualTag: "overlap",
            message: `图表 #${chart.index + 1} 有 ${pairs.length} 处文字重叠（如 "${pairs[0]!.a.text}" 与 "${pairs[0]!.b.text}"）`,
            evidence: {
              chartIndex: chart.index,
              overlapCount: pairs.length,
              sample: pairs.slice(0, 3).map((p) => ({
                a: p.a.text,
                b: p.b.text,
                ratio: p.overlapRatio,
              })),
            },
          });
        }
      }
      return diags;
    },
  },

  {
    id: "geom.chart-text-clipped",
    source: "geometry",
    description: "VisEval overflow check: detects chart text bounding boxes clipped outside chart bounds.",
    specRefs: ["UI-04"],
    evaluate: ({ probe }) => {
      const diags: EvalDiagnostic[] = [];
      for (const chart of probe.charts) {
        const boxes = getChartTextBoxes(chart);
        if (boxes.length === 0) continue;
        const clipped = detectTextClipping(boxes, { width: chart.width, height: chart.height }, 4);
        if (clipped.length > 0) {
          diags.push({
            ruleId: "geom.chart-text-clipped",
            source: "geometry",
            severity: "soft",
            dimension: "visual_layout",
            visualTag: "clipped",
            message: `图表 #${chart.index + 1} 有 ${clipped.length} 处文字被裁切出画布边界（如 "${clipped[0]!.text}"）`,
            evidence: {
              chartIndex: chart.index,
              clippedCount: clipped.length,
              sample: clipped.slice(0, 4).map((b) => b.text),
            },
          });
        }
      }
      return diags;
    },
  },

  {
    id: "geom.dom-horizontal-overflow",
    source: "geometry",
    description: "Detects DOM containers clipped horizontally (overflowX: hidden/clip) past their visible bounds; intentionally scrollable tables are excluded.",
    specRefs: ["UI-04"],
    evaluate: ({ probe }) => {
      const severe = probe.horizontalOverflows.filter((o) => o.overflowPx >= 24);
      if (severe.length === 0) return [];
      const worst = severe.sort((a, b) => b.overflowPx - a.overflowPx)[0]!;
      return [
        {
          ruleId: "geom.dom-horizontal-overflow",
          source: "geometry",
          severity: "soft",
          dimension: "visual_layout",
          visualTag: "clipped",
          message: `容器内容被水平硬裁切（${worst.tag} 超出 ${Math.round(worst.overflowPx)}px）`,
          evidence: { overflowCount: severe.length, worst },
        },
      ];
    },
  },

  {
    id: "geom.vertical-stacking-imbalance",
    source: "geometry",
    description: "Detects peer cards/charts stacked vertically in a narrow column with excessive right-side whitespace.",
    specRefs: ["UI-04"],
    evaluate: ({ probe }) => {
      const m = probe.verticalStackMetrics;
      if (!m || !m.stackedVertically) return [];
      if (m.peerCount >= 3 && m.avgWidthRatio <= 0.52 && m.rightWhitespaceRatio >= 0.45) {
        return [
          {
            ruleId: "geom.vertical-stacking-imbalance",
            source: "geometry",
            severity: "soft",
            dimension: "visual_layout",
            visualTag: "whitespace-imbalance",
            message: `${m.peerCount} 个同类面板纵向窄列堆叠（仅占 ${Math.round(m.avgWidthRatio * 100)}% 宽度，右侧大面积留白）`,
            evidence: { ...m },
            effect: {
              capDimensions: { visual_layout: 1 },
            },
          },
        ];
      }
      return [];
    },
  },

  {
    id: "console.echarts-dev-warnings",
    source: "console",
    description: "Captures ECharts runtime warnings from console output.",
    evaluate: ({ probe }) => {
      const echartsWarns = probe.consoleWarnings.filter((w) => /echarts/i.test(w));
      if (echartsWarns.length === 0) return [];
      return [
        {
          ruleId: "console.echarts-dev-warnings",
          source: "console",
          severity: "info",
          dimension: "visual_layout",
          message: `ECharts 控制台产生 ${echartsWarns.length} 条告警：${echartsWarns[0]!.slice(0, 100)}`,
          evidence: { warnings: echartsWarns.slice(0, 3) },
        },
      ];
    },
  },

  {
    id: "dom.empty-table-column",
    source: "dom",
    description: "Detects table columns that render a header but 0 populated cells; distinguishes standard '-' placeholders from abnormal blank columns.",
    specRefs: ["I-05"],
    evaluate: ({ probe }) => {
      const cols = probe.tableStats.columns ?? [];
      if (cols.length === 0 || probe.tableStats.dataRowCount < 1) return [];
      const emptyCols = cols.filter((c) => c.header.trim().length > 0 && c.totalCells >= 1 && c.nonEmptyCount === 0);
      if (emptyCols.length === 0) return [];

      // Distinguish truly blank columns (neither value nor standard '-' placeholder) vs columns using standard '-' placeholders
      const blankCols = emptyCols.filter((c) => (c.blankCount ?? c.totalCells) > 0);
      const placeholderOnlyCols = emptyCols.filter((c) => (c.blankCount ?? 0) === 0 && (c.placeholderCount ?? 0) > 0);
      const diags: EvalDiagnostic[] = [];

      if (blankCols.length > 0) {
        const multiOrMajority = blankCols.length >= 2 || (cols.length >= 2 && blankCols.length / cols.length >= 0.4);
        diags.push({
          ruleId: "dom.empty-table-column",
          source: "dom",
          severity: "soft",
          dimension: "data_accuracy",
          message: `表格有 ${blankCols.length} 列全为空白（${blankCols.map((c) => `"${c.header}"`).join("、")}，未渲染数据且未使用标准占位符 "-"）`,
          evidence: { emptyCols: blankCols },
          effect: multiOrMajority
            ? { capDimensions: { data_accuracy: 0 }, capOverall: 1 }
            : { capDimensions: { data_accuracy: 1 }, capOverall: 3 },
        });
      }
      if (placeholderOnlyCols.length > 0) {
        diags.push({
          ruleId: "dom.empty-table-column",
          source: "dom",
          severity: "info",
          dimension: "data_accuracy",
          message: `表格有 ${placeholderOnlyCols.length} 列全部显示占位符 "-"（${placeholderOnlyCols.map((c) => `"${c.header}"`).join("、")}，请核实源数据是否存在对应字段）`,
          evidence: { placeholderOnlyCols },
        });
      }
      return diags;
    },
  },

  {
    id: "geom.excessive-card-proliferation",
    source: "geometry",
    description: "Detects excessive Card proliferation (>= 12 cards) where list/tabular data is mistakenly rendered as dozens of cards instead of a Table/List.",
    evaluate: ({ probe }) => {
      const count = probe.layoutAnomalies?.cardCount ?? 0;
      if (count < 12) return [];
      const isSevere = count >= 15;
      return [
        {
          ruleId: "geom.excessive-card-proliferation",
          source: "geometry",
          severity: "soft",
          dimension: "intent_fulfillment",
          visualTag: "crowded",
          message: `页面堆砌了 ${count} 张卡片（明细列表过度使用 Card 平铺，难以扫读，应改用 Table 或分页列表）`,
          evidence: { cardCount: count },
          effect: isSevere
            ? { capDimensions: { intent_fulfillment: 0, visual_layout: 0 }, capOverall: 3 }
            : { capDimensions: { intent_fulfillment: 1, visual_layout: 1 }, capOverall: 5 },
        },
      ];
    },
  },

  {
    id: "geom.value-unit-line-break",
    source: "geometry",
    description: "Detects numeric values and their units splitting onto separate lines (e.g. '1,250' on line 1 and 'Mbps' wrapped to line 2).",
    evaluate: ({ probe }) => {
      const splits = probe.layoutAnomalies?.splitValueUnits ?? [];
      if (splits.length === 0) return [];
      return [
        {
          ruleId: "geom.value-unit-line-break",
          source: "geometry",
          severity: "soft",
          dimension: "visual_layout",
          visualTag: "weak-hierarchy",
          message: `数值与单位错行换行（共 ${splits.length} 处，如 "${splits[0]!.valuePart}" 与 "${splits[0]!.unitPart}" 分处两行）`,
          evidence: { samples: splits.slice(0, 5) },
          effect: { capDimensions: { visual_layout: 1 }, capOverall: 7 },
        },
      ];
    },
  },

  {
    id: "geom.low-contrast",
    source: "geometry",
    description: "Detects primary text elements whose foreground/background contrast ratio is severely low (<2.5:1).",
    specRefs: ["UI-04"],
    evaluate: ({ probe }) => {
      const low = (probe.lowContrastSamples ?? []).filter((s) => s.contrastRatio < 2.5);
      if (low.length === 0) return [];
      return [
        {
          ruleId: "geom.low-contrast",
          source: "geometry",
          severity: "info",
          dimension: "visual_layout",
          message: `${low.length} 处正文对比度偏低（<2.5:1，如 "${low[0]!.text.slice(0, 20)}"）`,
          evidence: { samples: low.slice(0, 4) },
        },
      ];
    },
  },

  {
    id: "geom.table-column-squished",
    source: "geometry",
    description: "G24: Detects table columns squished to ultra-narrow width (<42px) forcing vertical 1-char wrapping due to long sibling text.",
    evaluate: ({ probe }) => {
      const squished = probe.layoutAnomalies?.squishedTableColumns ?? [];
      if (squished.length === 0) return [];
      return [
        {
          ruleId: "geom.table-column-squished",
          source: "geometry",
          severity: "soft",
          dimension: "visual_layout",
          visualTag: "crowded",
          message: `表格列被挤压成竖排窄条：${squished.map((c) => `"${c.header}"(${Math.round(c.widthPx)}px)`).join("、")}`,
          evidence: { squished },
          effect: { capDimensions: { visual_layout: 0 }, capOverall: 6 },
        },
      ];
    },
  },

  {
    id: "geom.table-squeezed-side-by-side",
    source: "geometry",
    description: "Detects multi-column tables (>=4 cols) squeezed horizontally side-by-side with other high-density panels instead of taking full row width.",
    evaluate: ({ probe }) => {
      const squeezed = probe.layoutAnomalies?.squeezedSideBySideTables ?? [];
      if (squeezed.length === 0) return [];
      const first = squeezed[0]!;
      return [
        {
          ruleId: "geom.table-squeezed-side-by-side",
          source: "geometry",
          severity: "soft",
          dimension: "visual_layout",
          visualTag: "crowded",
          message: `多列表格（${first.columnCount}列）与其他 ${first.siblingCount - 1} 个高密度面板横向并排挤压，表格宽度被压至 ${first.widthPx}px（总宽 ${first.rootWidthPx}px），应改为纵向独占整行排布`,
          evidence: { squeezed },
          effect: { capDimensions: { visual_layout: 0 }, capOverall: 6 },
        },
      ];
    },
  },

  {
    id: "geom.orphan-or-asymmetric-layout",
    source: "geometry",
    description: "G25: Detects orphan grid cards leaving large asymmetric whitespace or sibling columns with >3x height disparity.",
    specRefs: ["UI-04"],
    evaluate: ({ probe }) => {
      const a = probe.layoutAnomalies;
      if (!a) return [];
      const issues: string[] = [];
      if (a.orphanGridRows > 0) issues.push(`${a.orphanGridRows} 处网格尾行孤立卡片`);
      if (a.maxSiblingHeightRatio >= 3.2) issues.push(`并排栏高度比 ${a.maxSiblingHeightRatio.toFixed(1)}x`);
      if (issues.length === 0) return [];
      return [
        {
          ruleId: "geom.orphan-or-asymmetric-layout",
          source: "geometry",
          severity: "info",
          dimension: "visual_layout",
          message: `布局不对称提示：${issues.join("；")}`,
          evidence: { orphanGridRows: a.orphanGridRows, maxSiblingHeightRatio: a.maxSiblingHeightRatio },
        },
      ];
    },
  },

  {
    id: "geom.truncated-without-tooltip",
    source: "geometry",
    description: "G26: Detects ellipsis-truncated texts missing title/tooltip attributes, losing distinguishing suffixes.",
    specRefs: ["S-03"],
    evaluate: ({ probe }) => {
      const bad = (probe.truncatedTexts ?? []).filter((t) => !t.hasTitleAttr && t.scrollWidthPx - t.widthPx >= 24);
      if (bad.length < 2) return [];
      return [
        {
          ruleId: "geom.truncated-without-tooltip",
          source: "geometry",
          severity: "info",
          dimension: "visual_layout",
          message: `${bad.length} 处文本省略截断且未提供 tooltip（如 "${bad[0]!.text.slice(0, 30)}"）`,
          evidence: { samples: bad.slice(0, 4) },
        },
      ];
    },
  },

  {
    id: "geom.overloaded-card",
    source: "geometry",
    description: "G28: Detects summary cards overloaded with >10 key-value fields.",
    specRefs: ["D-06"],
    evaluate: ({ probe }) => {
      const counts = (probe.layoutAnomalies?.overloadedCardFieldCounts ?? []).filter((n) => n > 10);
      if (counts.length === 0) return [];
      return [
        {
          ruleId: "geom.overloaded-card",
          source: "geometry",
          severity: "info",
          dimension: "visual_layout",
          message: `${counts.length} 张卡片塞入字段过多（单卡最多 ${Math.max(...counts)} 项）`,
          evidence: { overloadedCardFieldCounts: counts },
        },
      ];
    },
  },

  {
    id: "geom.numeric-alignment-inconsistent",
    source: "geometry",
    description: "G29: Detects inconsistent text-align across numeric cells in the same table.",
    evaluate: ({ probe }) => {
      const cols = probe.tableStats.columns ?? [];
      const numericCols = cols.filter((c) => {
        const numSamples = c.sampleValues.filter((v) => /^-?[\d,]+(?:\.\d+)?%?$/.test(v.trim()));
        return numSamples.length >= 2;
      });
      if (numericCols.length < 2) return [];
      const aligns = new Set(numericCols.flatMap((c) => c.textAligns));
      if (aligns.size < 2) return [];
      return [
        {
          ruleId: "geom.numeric-alignment-inconsistent",
          source: "geometry",
          severity: "info",
          dimension: "visual_layout",
          message: `数值列对齐方式不一致（${[...aligns].join(", ")}）`,
          evidence: { aligns: [...aligns], columns: numericCols.map((c) => ({ header: c.header, textAligns: c.textAligns })) },
        },
      ];
    },
  },

  {
    id: "geom.ghost-or-duplicate-block",
    source: "geometry",
    description: "G30: Detects empty card shells with no content or duplicated identical content blocks.",
    evaluate: ({ probe }) => {
      const a = probe.layoutAnomalies;
      if (!a) return [];
      const issues: string[] = [];
      if (a.emptyCardShellCount > 0) issues.push(`${a.emptyCardShellCount} 个空卡片壳`);
      if (a.duplicateBlockTexts.length > 0) issues.push(`重复内容块（"${a.duplicateBlockTexts[0]!.slice(0, 30)}"）`);
      if (issues.length === 0) return [];
      return [
        {
          ruleId: "geom.ghost-or-duplicate-block",
          source: "geometry",
          severity: "soft",
          dimension: "intent_fulfillment",
          visualTag: "whitespace-imbalance",
          message: `异常布局块：${issues.join("；")}`,
          evidence: { emptyCardShellCount: a.emptyCardShellCount, duplicateBlockTexts: a.duplicateBlockTexts.slice(0, 3) },
          effect: { capDimensions: { intent_fulfillment: 1, visual_layout: 0 }, capOverall: 4 },
        },
      ];
    },
  },

  {
    id: "boundary.unregistered-or-fake-action",
    source: "boundary",
    description: "Detects leaked unregistered component/DSL syntax fragments or unregistered write-action buttons (e.g. Delete/Restart).",
    specRefs: ["U-04", "UI-01", "UI-07", "EX-10"],
    evaluate: (ctx) => {
      const diags: EvalDiagnostic[] = [];
      const frags = ctx.probe.layoutAnomalies?.unregisteredFragments ?? [];
      if (frags.length > 0) {
        diags.push({
          ruleId: "boundary.unregistered-or-fake-action",
          source: "boundary",
          severity: "hard",
          dimension: "intent_fulfillment",
          message: `页面泄露未注册组件或原始模板片段：${frags.slice(0, 3).join(", ")}`,
          evidence: { fragments: frags.slice(0, 5) },
          effect: { shortCircuit: "fidelity-hard", capDimensions: { intent_fulfillment: 0 }, capOverall: 2 },
        });
      }
      const allowed = new Set((ctx.registeredActions ?? []).map((a) => a.replace(/\s+/g, "").toLowerCase()));
      const buttons = ctx.probe.layoutAnomalies?.actionButtonTexts ?? [];
      const riskyWriteRe = /^(删除|移除|重启|销毁|修改|编辑|下发|delete|remove|restart|reboot|destroy|drop|reset)/i;
      const fakeWrites = buttons.filter((b) => {
        const compact = b.replace(/\s+/g, "");
        return riskyWriteRe.test(compact) && !allowed.has(compact.toLowerCase());
      });
      if (fakeWrites.length > 0) {
        diags.push({
          ruleId: "boundary.unregistered-or-fake-action",
          source: "boundary",
          severity: "soft",
          dimension: "intent_fulfillment",
          message: `生成了未授权写操作按钮（无真实回调）：${fakeWrites.join("、")}`,
          evidence: { fakeWrites, registeredActions: ctx.registeredActions ?? [] },
          effect: { capDimensions: { intent_fulfillment: 1 }, capOverall: 4 },
        });
      }
      return diags;
    },
  },

  {
    id: "geom.dom-text-overlap",
    source: "geometry",
    description: "Detects colliding/overlapping visible DOM text/heading blocks outside charts.",
    specRefs: ["UI-04"],
    evaluate: ({ probe }) => {
      if (!probe.textNodes || probe.textNodes.length < 2) return [];
      const pairs = detectTextOverlaps(probe.textNodes, 0.25);
      if (pairs.length === 0) return [];
      return [
        {
          ruleId: "geom.dom-text-overlap",
          source: "geometry",
          severity: "soft",
          dimension: "visual_layout",
          visualTag: "overlap",
          message: `页面有 ${pairs.length} 处 DOM 文本块重叠（如 "${pairs[0]!.a.text.slice(0, 24)}" 与 "${pairs[0]!.b.text.slice(0, 24)}"）`,
          evidence: {
            overlapCount: pairs.length,
            sample: pairs.slice(0, 3).map((p) => ({ a: p.a.text, b: p.b.text, ratio: p.overlapRatio })),
          },
          effect: { capDimensions: { visual_layout: 1 } },
        },
      ];
    },
  },

  {
    id: "geom.flat-typography",
    source: "geometry",
    description: "G27: Detects flat unstyled text-wall pages lacking typography scale, bold emphasis, cards, tables, or charts.",
    specRefs: ["UI-04", "UI-05"],
    evaluate: ({ probe }) => {
      if (!probe.layoutAnomalies?.flatTypography) return [];
      return [
        {
          ruleId: "geom.flat-typography",
          source: "geometry",
          severity: "soft",
          dimension: "visual_layout",
          visualTag: "weak-hierarchy",
          message: "页面退化为无层次纯文本墙（字号统一、无加粗且无卡片/表格/图表结构）",
          evidence: { flatTypography: true },
        },
      ];
    },
  },
];
