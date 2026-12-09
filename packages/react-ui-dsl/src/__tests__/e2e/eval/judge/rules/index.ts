import type { VisualIssueTag } from "../../types.ts";
import type {
  DeterministicAssessment,
  EvalContext,
  EvalDiagnostic,
  EvalRule,
  InputAuditResult,
  RenderedFacts,
} from "../types.ts";
import { AVA_RULES } from "./ava-chart.ts";
import { CONTENT_AND_I18N_RULES, extractRenderedFacts } from "./content-facts.ts";
import { DATA_FIDELITY_RULES } from "./data-fidelity.ts";
import { computeDataCoverage, DOM_GEOM_RULES } from "./dom-geom.ts";
import { auditInputSpec } from "./l0-input-audit.ts";

export { AVA_RULES } from "./ava-chart.ts";
export { CONTENT_AND_I18N_RULES, extractRenderedFacts } from "./content-facts.ts";
export { DATA_FIDELITY_RULES } from "./data-fidelity.ts";
export {
  collectRenderedSurfaceCorpus,
  computeDataCoverage,
  detectTextClipping,
  detectTextOverlaps,
  DOM_GEOM_RULES,
  extractSalientDataTokens,
  getChartTextBoxes,
  hasAnyNonEmptyChartVisual,
  rectIntersectionArea,
} from "./dom-geom.ts";
export { auditInputSpec, isTechnicalIdentifier } from "./l0-input-audit.ts";

export const DEFAULT_RULES: EvalRule[] = [
  ...DOM_GEOM_RULES,
  ...DATA_FIDELITY_RULES,
  ...CONTENT_AND_I18N_RULES,
  ...AVA_RULES,
];

/**
 * Weighted overall score (0-10) with core weakness gating (木桶短板熔断):
 * - data_accuracy (50%) + intent_fulfillment (35%) + visual_layout (15%)
 * - Hard caps: data_accuracy=0 -> <=1, data_accuracy=1 -> <=3, intent_fulfillment=0 -> <=3, intent_fulfillment=1 -> <=5
 */
export function computeWeightedOverall(dims: {
  data_accuracy: number;
  intent_fulfillment: number;
  visual_layout: number;
}): number {
  const weighted =
    dims.data_accuracy * 0.5 +
    dims.intent_fulfillment * 0.35 +
    dims.visual_layout * 0.15;
  let score = Math.max(0, Math.min(10, Math.round((weighted / 3) * 10)));
  if (dims.data_accuracy <= 0) score = Math.min(score, 1);
  else if (dims.data_accuracy === 1) score = Math.min(score, 3);
  if (dims.intent_fulfillment <= 0) score = Math.min(score, 3);
  else if (dims.intent_fulfillment === 1) score = Math.min(score, 5);
  return score;
}

export function buildRenderedEvidenceSummary(
  ctx: EvalContext,
  diagnostics: EvalDiagnostic[],
  dataCoverageRatio: number | null,
  inputAudit: InputAuditResult,
  renderedFacts: RenderedFacts,
): string {
  const { probe } = ctx;
  const lines: string[] = [
    `Rendered container: ${Math.round(probe.containerRect.width)}x${Math.round(probe.containerRect.height)}px`,
  ];

  if (ctx.referenceDate) {
    lines.push(`Reference current date (now): ${ctx.referenceDate}`);
  }
  if (ctx.i18nConfig) {
    lines.push(
      `I18n contract: mode=${ctx.i18nConfig.mode ?? "unspecified"}, targetLanguage=${ctx.i18nConfig.targetLanguage ?? "unspecified"}, locale=${ctx.i18nConfig.locale ?? "unspecified"}, percentScaleDeclared=${Boolean(ctx.i18nConfig.percentScaleDeclared)}`,
    );
  }
  const m1Violations = inputAudit.violations.filter((v) => v.level === "M1");
  if (m1Violations.length > 0) {
    lines.push(
      `L0 Input Spec Audit (degradeMode=${inputAudit.degradeMode}): ${m1Violations.map((v) => `[${v.level}:${v.code}] ${v.summary}`).join(" | ")}`,
    );
  }
  if (probe.hasRenderError) {
    lines.push(`Render error banner: ${probe.renderErrorText ?? "yes"}`);
  }
  if (probe.tableStats.tableCount > 0) {
    const colSummary = probe.tableStats.columns?.length
      ? `, columns=[${probe.tableStats.columns
          .map(
            (c) =>
              `${c.header}(值=${c.nonEmptyCount},占位=${c.placeholderCount ?? 0},真空白=${c.blankCount ?? 0}/${c.totalCells})`,
          )
          .join(", ")}]`
      : "";
    const perTableSummary = probe.tableStats.tables?.length
      ? `, perTable=[${probe.tableStats.tables.map((t) => `#${t.index + 1}(rows=${t.dataRowCount}${t.hasEmptyState ? ",EMPTY" : ""})`).join(", ")}]`
      : "";
    const pagSummary =
      probe.tableStats.paginationTotal != null ? `, paginationTotal=${probe.tableStats.paginationTotal}` : "";
    lines.push(
      `Tables: ${probe.tableStats.tableCount} (dataRows=${probe.tableStats.dataRowCount}, emptyStates=${probe.tableStats.emptyStateCount}${perTableSummary}${pagSummary}${colSummary})`,
    );
  }
  if ((probe.layoutAnomalies?.cardCount ?? 0) > 0) {
    lines.push(`Rendered Card count: ${probe.layoutAnomalies!.cardCount}`);
  }
  if ((probe.layoutAnomalies?.splitValueUnits?.length ?? 0) > 0) {
    lines.push(
      `Value/unit line breaks detected: ${probe.layoutAnomalies!.splitValueUnits!.map((s) => `"${s.valuePart}" / "${s.unitPart}" (dy=${s.deltaY}px)`).join("; ")}`,
    );
  }
  if ((probe.layoutAnomalies?.squeezedSideBySideTables?.length ?? 0) > 0) {
    lines.push(
      `Side-by-side squeezed tables detected: ${probe.layoutAnomalies!.squeezedSideBySideTables!.map((t) => `${t.columnCount}-col table squeezed to ${t.widthPx}px/${t.rootWidthPx}px beside ${t.siblingCount - 1} sibling panel(s)`).join("; ")}`,
    );
  }
  if (probe.emptyIndicatorTexts.length > 0) {
    lines.push(`Empty-state indicators: ${probe.emptyIndicatorTexts.join(", ")}`);
  }
  if (dataCoverageRatio !== null) {
    lines.push(`Measured dataModel value coverage on screen: ${Math.round(dataCoverageRatio * 100)}%`);
  }
  if (renderedFacts.detectedDateRange) {
    const r = renderedFacts.detectedDateRange;
    lines.push(`Detected rendered date range: ${r.min} ~ ${r.max} (span ${r.spanDays} days, ${r.sampleCount} date tokens)`);
  }
  if (renderedFacts.ungroundedNumbers.length > 0) {
    lines.push(`Numbers on screen not directly found in dataModel: ${renderedFacts.ungroundedNumbers.slice(0, 12).join(", ")}`);
  }
  if (probe.badges && probe.badges.length > 0) {
    lines.push(
      `Rendered semantic badges/tags: ${probe.badges.slice(0, 15).map((b) => `"${b.text}"(${b.semanticTone})`).join(", ")}`,
    );
  }

  if (probe.charts.length > 0) {
    lines.push(`Charts rendered: ${probe.charts.length}`);
    for (const chart of probe.charts) {
      const opt = chart.optionSummary;
      const seriesDesc = opt
        ? opt.series
            .map(
              (s) =>
                `${s.type}${s.name ? `(${s.name})` : ""}[valid=${s.validNumericPoints}/${s.totalPoints}, min=${s.minValue}, max=${s.maxValue}, samples=${s.sampleValues.slice(0, 6).join(",")}]`,
            )
            .join(", ")
        : "option unavailable";
      const axisDesc = opt
        ? opt.axes
            .map((a) => {
              const namePart = a.name ? `name="${a.name}"` : "";
              const catPart =
                a.categories.length > 0
                  ? `cats(${a.categories.length}): ${a.categories.slice(0, 6).join(", ")}${a.categories.length > 6 ? ` ... ${a.categories.slice(-2).join(", ")}` : ""}`
                  : "";
              return `${a.axis}[${a.type}${namePart ? ` ${namePart}` : ""}${catPart ? ` ${catPart}` : ""}]`;
            })
            .join("; ")
        : "";
      const zrDesc = chart.zrStats
        ? `zrDataGraphics=${chart.zrStats.dataGraphicCount}${chart.zrStats.barGraphicCount !== undefined ? `, bars=${chart.zrStats.barGraphicCount}` : ""}${chart.zrStats.sectorGraphicCount !== undefined ? `, sectors=${chart.zrStats.sectorGraphicCount}` : ""}${chart.zrStats.lineGraphicCount !== undefined ? `, lines=${chart.zrStats.lineGraphicCount}` : ""}${chart.zrStats.symbolGraphicCount !== undefined ? `, symbols=${chart.zrStats.symbolGraphicCount}` : ""}, zrTexts=${chart.zrStats.textBoxes.length}${chart.zrStats.renderedAxisTicks?.length ? `, renderedTicks=[${chart.zrStats.renderedAxisTicks.slice(0, 8).join(", ")}]` : ""}`
        : chart.svgStats
          ? `svgGraphics=${chart.svgStats.graphicCount}, svgTexts=${chart.svgStats.textBoxes.length}`
          : chart.canvasStats
            ? `canvasNonEmpty=${(chart.canvasStats.nonEmptyPixelRatio * 100).toFixed(2)}%`
            : "no-geom";
      lines.push(
        `  - Chart #${chart.index + 1} (${chart.renderer}, ${Math.round(chart.width)}x${Math.round(chart.height)}): ${seriesDesc}${axisDesc ? ` | ${axisDesc}` : ""} | ${zrDesc}`,
      );
      if (chart.ariaLabel) {
        lines.push(`    aria-label: ${chart.ariaLabel.slice(0, 300)}`);
      }
    }
  }

  if (renderedFacts.summaryBlock) {
    lines.push(renderedFacts.summaryBlock);
  }

  const trimmedText = probe.visibleText.replace(/\s+/g, " ").trim();
  lines.push(
    `Rendered visible text (truncated to 2000 chars): ${trimmedText.slice(0, 2000) || "(empty)"}`,
  );

  const actionableDiags = diagnostics.filter((d) => d.severity !== "info");
  const infoDiags = diagnostics.filter((d) => d.severity === "info");
  if (actionableDiags.length > 0) {
    lines.push(`Automated probe & rule findings (${actionableDiags.length}):`);
    for (const d of actionableDiags) {
      lines.push(
        `  - [${d.severity.toUpperCase()}][${d.ruleId}] (${d.dimension}${d.visualTag ? `, tag=${d.visualTag}` : ""}): ${d.message}`,
      );
    }
  } else {
    lines.push(`Automated probe & rule findings: none (all deterministic checks passed).`);
  }
  if (infoDiags.length > 0) {
    lines.push(`Informational notes (non-blocking, verify in context, ${infoDiags.length}):`);
    for (const d of infoDiags) {
      lines.push(`  - [INFO][${d.ruleId}] (${d.dimension}): ${d.message}`);
    }
  }

  return lines.join("\n");
}

function synthesizeDeterministicScore(
  hardDiagnostics: EvalDiagnostic[],
  softDiagnostics: EvalDiagnostic[],
  visualIssues: VisualIssueTag[],
): DeterministicAssessment["deterministicScore"] {
  let data_accuracy = 3;
  let intent_fulfillment = 3;
  let visual_layout = 3;

  const shortCircuits = hardDiagnostics.map((d) => d.effect?.shortCircuit).filter(Boolean);

  if (shortCircuits.includes("crash")) {
    return {
      data_accuracy: 0,
      intent_fulfillment: 0,
      visual_layout: 0,
      overall: 0,
      feedback: hardDiagnostics.map((d) => d.message).join("；"),
    };
  }

  if (shortCircuits.includes("missing-data")) {
    data_accuracy = 0;
    intent_fulfillment = hardDiagnostics.some((d) => d.dimension === "intent_fulfillment") ? 0 : 1;
    visual_layout = visualIssues.length > 0 ? 1 : 2;
    let overall = 1;
    for (const d of hardDiagnostics) {
      if (d.effect?.capOverall !== undefined) overall = Math.min(overall, d.effect.capOverall);
    }
    return {
      data_accuracy,
      intent_fulfillment,
      visual_layout,
      overall,
      feedback: hardDiagnostics.map((d) => d.message).join("；"),
    };
  }

  if (shortCircuits.includes("dirty-chart")) {
    return {
      data_accuracy: 0,
      intent_fulfillment: 1,
      visual_layout: 2,
      overall: 1,
      feedback: hardDiagnostics.map((d) => d.message).join("；"),
    };
  }

  if (hardDiagnostics.length > 0) {
    for (const d of hardDiagnostics) {
      if (d.dimension === "data_accuracy") data_accuracy = Math.min(data_accuracy, 0);
      if (d.dimension === "intent_fulfillment") intent_fulfillment = Math.min(intent_fulfillment, 0);
      if (d.dimension === "visual_layout") visual_layout = Math.min(visual_layout, 0);
    }
    let overall = computeWeightedOverall({ data_accuracy, intent_fulfillment, visual_layout });
    for (const d of hardDiagnostics) {
      if (d.effect?.capOverall !== undefined) overall = Math.min(overall, d.effect.capOverall);
      if (d.effect?.capDimensions) {
        if (d.effect.capDimensions.data_accuracy !== undefined)
          data_accuracy = Math.min(data_accuracy, d.effect.capDimensions.data_accuracy);
        if (d.effect.capDimensions.intent_fulfillment !== undefined)
          intent_fulfillment = Math.min(intent_fulfillment, d.effect.capDimensions.intent_fulfillment);
        if (d.effect.capDimensions.visual_layout !== undefined)
          visual_layout = Math.min(visual_layout, d.effect.capDimensions.visual_layout);
      }
    }
    return {
      data_accuracy,
      intent_fulfillment,
      visual_layout,
      overall,
      feedback: hardDiagnostics.map((d) => d.message).join("；"),
    };
  }

  for (const d of softDiagnostics) {
    if (d.dimension === "data_accuracy") data_accuracy = Math.max(1, data_accuracy - 1);
    if (d.dimension === "intent_fulfillment") intent_fulfillment = Math.max(1, intent_fulfillment - 1);
    if (d.dimension === "visual_layout") visual_layout = Math.max(1, visual_layout - 1);
    if (d.effect?.capDimensions) {
      if (d.effect.capDimensions.data_accuracy !== undefined)
        data_accuracy = Math.min(data_accuracy, d.effect.capDimensions.data_accuracy);
      if (d.effect.capDimensions.intent_fulfillment !== undefined)
        intent_fulfillment = Math.min(intent_fulfillment, d.effect.capDimensions.intent_fulfillment);
      if (d.effect.capDimensions.visual_layout !== undefined)
        visual_layout = Math.min(visual_layout, d.effect.capDimensions.visual_layout);
    }
  }
  if (visualIssues.length > 0) {
    visual_layout = Math.min(visual_layout, 2);
  }

  let overall = computeWeightedOverall({
    data_accuracy,
    intent_fulfillment,
    visual_layout,
  });
  for (const d of softDiagnostics) {
    if (d.effect?.capOverall !== undefined) {
      overall = Math.min(overall, d.effect.capOverall);
    }
  }

  const feedback =
    softDiagnostics.length > 0
      ? softDiagnostics.map((d) => d.message).join("；")
      : "无明显问题";

  return {
    data_accuracy,
    intent_fulfillment,
    visual_layout,
    overall,
    feedback,
  };
}

export function evaluateDeterministic(
  rawCtx: EvalContext,
  options?: {
    customRules?: EvalRule[];
    enableVlmEscalation?: boolean;
    alwaysEscalateChartsToVlm?: boolean;
    extraRules?: EvalRule[];
    factsBuilder?: (ctx: EvalContext) => RenderedFacts;
  },
): DeterministicAssessment {
  const inputAudit = rawCtx.inputAudit ?? auditInputSpec(rawCtx);
  const ctx: EvalContext = { ...rawCtx, inputAudit };

  const rules: EvalRule[] = [
    ...DEFAULT_RULES,
    ...(options?.extraRules ?? []),
    ...(options?.customRules ?? []),
  ];

  const diagnostics: EvalDiagnostic[] = [];
  for (const rule of rules) {
    diagnostics.push(...rule.evaluate(ctx));
  }

  const hardDiagnostics = diagnostics.filter((d) => d.severity === "hard");
  const softDiagnostics = diagnostics.filter((d) => d.severity === "soft");

  const visualIssues: VisualIssueTag[] = [];
  const seenTags = new Set<VisualIssueTag>();
  for (const d of diagnostics) {
    if (d.visualTag && !seenTags.has(d.visualTag)) {
      seenTags.add(d.visualTag);
      visualIssues.push(d.visualTag);
    }
  }

  const cov = computeDataCoverage(ctx);
  const shouldShortCircuit = hardDiagnostics.length > 0;

  const escalationReasons: string[] = [];
  if (!shouldShortCircuit && options?.enableVlmEscalation === true) {
    if (visualIssues.length > 0) {
      escalationReasons.push(`soft visual issues: ${visualIssues.join(",")}`);
    }
    const effectVlm = diagnostics.filter((d) => d.effect?.escalateVlm && !d.visualTag);
    if (effectVlm.length > 0) {
      escalationReasons.push(`rule requested visual review: ${effectVlm.map((d) => d.ruleId).join(",")}`);
    }
    const opaqueCanvasCharts = ctx.probe.charts.filter(
      (c) => !c.hasEChartsInstance && c.renderer === "canvas" && (!c.svgStats || c.svgStats.textBoxes.length === 0),
    );
    if (opaqueCanvasCharts.length > 0) {
      escalationReasons.push(`opaque canvas chart(s) without ECharts instance (${opaqueCanvasCharts.length})`);
    }
    if (options?.alwaysEscalateChartsToVlm && ctx.probe.charts.length > 0) {
      escalationReasons.push(`chart visual confirmation requested (${ctx.probe.charts.length} chart(s))`);
    }
    if (ctx.probe.charts.length >= 2) {
      escalationReasons.push(`multi-chart layout (${ctx.probe.charts.length} charts)`);
    }
  }

  const shouldEscalateToVlm = !shouldShortCircuit && options?.enableVlmEscalation === true && escalationReasons.length > 0;
  const deterministicScore = synthesizeDeterministicScore(
    hardDiagnostics,
    softDiagnostics,
    visualIssues,
  );
  const renderedFacts = options?.factsBuilder ? options.factsBuilder(ctx) : extractRenderedFacts(ctx);
  const renderedEvidenceSummary = buildRenderedEvidenceSummary(
    ctx,
    diagnostics,
    cov.ratio,
    inputAudit,
    renderedFacts,
  );

  return {
    inputAudit,
    renderedFacts,
    diagnostics,
    hardDiagnostics,
    softDiagnostics,
    visualIssues,
    shouldShortCircuit,
    shouldEscalateToVlm,
    escalationReasons,
    deterministicScore,
    dataCoverageRatio: cov.ratio,
    renderedEvidenceSummary,
  };
}
