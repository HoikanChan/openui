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
  if (inputAudit.violations.length > 0) {
    lines.push(
      `L0 Input Spec Audit (degradeMode=${inputAudit.degradeMode}): ${inputAudit.violations.map((v) => `[${v.level}:${v.code}] ${v.summary}`).join(" | ")}`,
    );
  }
  if (probe.hasRenderError) {
    lines.push(`Render error banner: ${probe.renderErrorText ?? "yes"}`);
  }
  if (probe.tableStats.tableCount > 0) {
    const colSummary = probe.tableStats.columns?.length
      ? `, columns=[${probe.tableStats.columns.map((c) => `${c.header}(${c.nonEmptyCount}/${c.totalCells})`).join(", ")}]`
      : "";
    const pagSummary =
      probe.tableStats.paginationTotal != null ? `, paginationTotal=${probe.tableStats.paginationTotal}` : "";
    lines.push(
      `Tables: ${probe.tableStats.tableCount} (dataRows=${probe.tableStats.dataRowCount}, emptyStates=${probe.tableStats.emptyStateCount}${pagSummary}${colSummary})`,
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
        ? `zrDataGraphics=${chart.zrStats.dataGraphicCount}, zrTexts=${chart.zrStats.textBoxes.length}${chart.zrStats.renderedAxisTicks?.length ? `, renderedTicks=[${chart.zrStats.renderedAxisTicks.slice(0, 8).join(", ")}]` : ""}`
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

  if (diagnostics.length > 0) {
    lines.push(`Automated probe & rule findings (${diagnostics.length}):`);
    for (const d of diagnostics) {
      lines.push(
        `  - [${d.severity.toUpperCase()}][${d.ruleId}] (${d.dimension}${d.visualTag ? `, tag=${d.visualTag}` : ""}): ${d.message}`,
      );
    }
  } else {
    lines.push(`Automated probe & rule findings: none (all deterministic checks passed).`);
  }

  return lines.join("\n");
}

function synthesizeDeterministicScore(
  hardDiagnostics: EvalDiagnostic[],
  softDiagnostics: EvalDiagnostic[],
  visualIssues: VisualIssueTag[],
): DeterministicAssessment["deterministicScore"] {
  let component_fit = 3;
  let data_completeness = 3;
  let format_quality = 3;
  let layout_coherence = 3;

  const shortCircuits = hardDiagnostics.map((d) => d.effect?.shortCircuit).filter(Boolean);

  if (shortCircuits.includes("crash")) {
    return {
      component_fit: 0,
      data_completeness: 0,
      format_quality: 0,
      layout_coherence: 0,
      overall: 0,
      feedback: `[L1 deterministic] ${hardDiagnostics[0]!.message}`,
    };
  }

  if (shortCircuits.includes("missing-data")) {
    data_completeness = 0;
    format_quality = 0;
    component_fit = hardDiagnostics.some((d) => d.dimension === "component_fit") ? 0 : 2;
    layout_coherence = visualIssues.length > 0 ? 1 : 2;
    const overall = Math.min(3, Math.max(1, component_fit + layout_coherence - 1));
    return {
      component_fit,
      data_completeness,
      format_quality,
      layout_coherence,
      overall,
      feedback: `[L1 deterministic] Missing rendered data / empty state: ${hardDiagnostics.map((d) => d.message).join(" | ")}`,
    };
  }

  if (shortCircuits.includes("dirty-chart")) {
    return {
      component_fit: 2,
      data_completeness: 1,
      format_quality: 0,
      layout_coherence: 2,
      overall: 3,
      feedback: `[L1 deterministic] ${hardDiagnostics.map((d) => d.message).join(" | ")}`,
    };
  }

  if (hardDiagnostics.length > 0) {
    for (const d of hardDiagnostics) {
      if (d.dimension === "component_fit") component_fit = Math.min(component_fit, 1);
      if (d.dimension === "data_completeness") data_completeness = Math.min(data_completeness, 1);
      if (d.dimension === "format_quality") format_quality = Math.min(format_quality, 1);
      if (d.dimension === "layout_coherence") layout_coherence = Math.min(layout_coherence, 1);
    }
    let overall = 3;
    for (const d of hardDiagnostics) {
      if (d.effect?.capOverall !== undefined) overall = Math.min(overall, d.effect.capOverall);
      if (d.effect?.capDimensions) {
        if (d.effect.capDimensions.component_fit !== undefined)
          component_fit = Math.min(component_fit, d.effect.capDimensions.component_fit);
        if (d.effect.capDimensions.data_completeness !== undefined)
          data_completeness = Math.min(data_completeness, d.effect.capDimensions.data_completeness);
        if (d.effect.capDimensions.format_quality !== undefined)
          format_quality = Math.min(format_quality, d.effect.capDimensions.format_quality);
        if (d.effect.capDimensions.layout_coherence !== undefined)
          layout_coherence = Math.min(layout_coherence, d.effect.capDimensions.layout_coherence);
      }
    }
    return {
      component_fit,
      data_completeness,
      format_quality,
      layout_coherence,
      overall,
      feedback: `[L1 deterministic] ${hardDiagnostics.map((d) => d.message).join(" | ")}`,
    };
  }

  for (const d of softDiagnostics) {
    if (d.dimension === "component_fit") component_fit = Math.max(1, component_fit - 1);
    if (d.dimension === "data_completeness") data_completeness = Math.max(1, data_completeness - 1);
    if (d.dimension === "format_quality") format_quality = Math.max(1, format_quality - 1);
    if (d.dimension === "layout_coherence") layout_coherence = Math.max(1, layout_coherence - 1);
    if (d.effect?.capDimensions) {
      if (d.effect.capDimensions.component_fit !== undefined)
        component_fit = Math.min(component_fit, d.effect.capDimensions.component_fit);
      if (d.effect.capDimensions.data_completeness !== undefined)
        data_completeness = Math.min(data_completeness, d.effect.capDimensions.data_completeness);
      if (d.effect.capDimensions.format_quality !== undefined)
        format_quality = Math.min(format_quality, d.effect.capDimensions.format_quality);
      if (d.effect.capDimensions.layout_coherence !== undefined)
        layout_coherence = Math.min(layout_coherence, d.effect.capDimensions.layout_coherence);
    }
  }
  if (visualIssues.length > 0) {
    layout_coherence = Math.min(layout_coherence, 2);
  }

  const rawSum = component_fit + data_completeness + format_quality + layout_coherence;
  let overall = Math.round((rawSum / 12) * 10);
  for (const d of softDiagnostics) {
    if (d.effect?.capOverall !== undefined) {
      overall = Math.min(overall, d.effect.capOverall);
    }
  }

  const feedback =
    softDiagnostics.length > 0
      ? `[L1 deterministic] ${softDiagnostics.map((d) => d.message).join(" | ")}`
      : "[L1 deterministic] Passed all automated DOM, ECharts, geometry, and AVA checks.";

  return {
    component_fit,
    data_completeness,
    format_quality,
    layout_coherence,
    overall,
    feedback,
  };
}

export function evaluateDeterministic(
  rawCtx: EvalContext,
  options?: {
    customRules?: EvalRule[];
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
  if (!shouldShortCircuit) {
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

  const shouldEscalateToVlm = !shouldShortCircuit && escalationReasons.length > 0;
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
