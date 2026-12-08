import type { VisualIssueTag } from "../types.ts";
import { VISUAL_ISSUE_TAGS } from "../types.ts";
import { buildJudgeSystemPrompt } from "./rubric.ts";
import { auditInputSpec, evaluateDeterministic } from "./rules/index.ts";
import type {
  DeterministicAssessment,
  EnrichedJudgeScore,
  EvalDiagnostic,
  TieredJudgeInput,
  TieredJudgeOptions,
} from "./types.ts";

interface RawLlmJudgeResponse {
  component_fit: number;
  data_completeness: number;
  format_quality: number;
  layout_coherence: number;
  overall: number;
  feedback: string;
  visual_issues?: unknown;
  needs_visual_review?: boolean;
}

const TEXT_JUDGE_PREAMBLE = `
[Grounded DOM & ECharts Probe Mode]
No screenshot is attached for this pass. Instead, you are given ground-truth runtime measurements extracted directly from the rendered Chromium DOM, ECharts instances (getOption + ZRender displayList bounding boxes), L0 input specification audit tags, and extracted rendered facts.
Treat the "Rendered Runtime Evidence" section as primary ground truth for what actually appeared on screen:
- Never assume data appeared just because the DSL mentions a field; rely on the rendered visible text, table row count, chart series counts, rendered axis ticks, badges, and measured data coverage.
- If you suspect a visual/layout issue that cannot be verified from the structured evidence alone (such as complex multi-chart composition, flat visual hierarchy, or subtle overlap/crowding), include "needs_visual_review": true as an additional boolean field in your JSON response so the pipeline escalates to a VLM screenshot check.
`.trim();

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.round(value)));
}

export function normalizeVisualIssues(value: unknown): VisualIssueTag[] {
  if (!Array.isArray(value)) return [];
  const allowed = new Set<string>(VISUAL_ISSUE_TAGS);
  const normalized: VisualIssueTag[] = [];
  const seen = new Set<VisualIssueTag>();
  for (const item of value) {
    if (typeof item !== "string") continue;
    const tag = item.trim().toLowerCase();
    if (!allowed.has(tag) || seen.has(tag as VisualIssueTag)) continue;
    normalized.push(tag as VisualIssueTag);
    seen.add(tag as VisualIssueTag);
  }
  return normalized;
}

function extractLastJsonObject(text: string): string | null {
  for (let i = text.length - 1; i >= 0; i--) {
    if (text[i] !== "}") continue;
    let depth = 0;
    for (let j = i; j >= 0; j--) {
      if (text[j] === "}") depth++;
      if (text[j] === "{") {
        depth--;
        if (depth === 0) return text.slice(j, i + 1);
      }
    }
  }
  return null;
}

export function parseLlmJudgeResponse(content: string, fixtureId: string): RawLlmJudgeResponse {
  const stripped = content.trim().replace(/^```json\s*/i, "").replace(/```\s*$/, "");
  try {
    return JSON.parse(stripped) as RawLlmJudgeResponse;
  } catch {
    const json = extractLastJsonObject(stripped);
    if (json) {
      try {
        return JSON.parse(json) as RawLlmJudgeResponse;
      } catch {
        // fall through
      }
    }
    throw new Error(
      `Judge returned unparseable response for ${fixtureId}: ${content.slice(0, 200)}`,
    );
  }
}

export function buildGroundedUserText(
  input: TieredJudgeInput,
  assessment: DeterministicAssessment | null,
): string {
  const sections: string[] = [`Fixture ID: ${input.fixtureId}`];

  if (input.userInput) {
    sections.push("", `User Request (userInput): ${input.userInput}`);
  }
  if (input.suggestion) {
    sections.push("", `Generation Suggestion / Constraints: ${input.suggestion}`);
  }
  if (input.referenceDate) {
    sections.push("", `Current Reference Date (now): ${input.referenceDate}`);
  }
  if (input.i18nConfig) {
    sections.push("", `I18n Contract: ${JSON.stringify(input.i18nConfig)}`);
  }
  if (input.registeredComponents?.length) {
    sections.push("", `Registered Components Allowlist: ${input.registeredComponents.join(", ")}`);
  }
  if (input.registeredActions?.length) {
    sections.push("", `Registered Actions Allowlist: ${input.registeredActions.join(", ")}`);
  }

  sections.push(
    "",
    "Data model (JSON):",
    "```json",
    JSON.stringify(input.dataModel, null, 2),
    "```",
    "",
    "Generated DSL:",
    "```",
    input.dsl,
    "```",
  );

  if (assessment) {
    sections.push(
      "",
      "Rendered Runtime Evidence (L0 Input Audit + DOM + ECharts + AVA + Rendered Facts):",
      assessment.renderedEvidenceSummary,
    );
  }

  return sections.join("\n");
}

function mergeTags(a: VisualIssueTag[], b: VisualIssueTag[]): VisualIssueTag[] {
  const out: VisualIssueTag[] = [];
  const seen = new Set<VisualIssueTag>();
  for (const tag of [...a, ...b]) {
    if (!seen.has(tag)) {
      seen.add(tag);
      out.push(tag);
    }
  }
  return out;
}

/**
 * Applies declarative RuleEffect guardrails emitted by L1 diagnostics so the LLM/VLM
 * cannot override verified runtime defects. Zero hardcoded ruleId branching.
 */
function applyDeterministicGuardrails(
  raw: RawLlmJudgeResponse,
  assessment: DeterministicAssessment | null,
): {
  component_fit: number;
  data_completeness: number;
  format_quality: number;
  layout_coherence: number;
  overall: number;
  visual_issues: VisualIssueTag[];
  feedback: string;
} {
  let component_fit = clamp(raw.component_fit, 0, 3);
  let data_completeness = clamp(raw.data_completeness, 0, 3);
  let format_quality = clamp(raw.format_quality, 0, 3);
  let layout_coherence = clamp(raw.layout_coherence, 0, 3);
  let overall = clamp(raw.overall, 0, 10);
  const llmTags = normalizeVisualIssues(raw.visual_issues);
  const detTags = assessment?.visualIssues ?? [];
  const visual_issues = mergeTags(llmTags, detTags);

  if (visual_issues.length > 0 && layout_coherence > 2) {
    layout_coherence = 2;
  }

  const diags: EvalDiagnostic[] = assessment?.diagnostics ?? [];
  for (const d of diags) {
    const eff = d.effect;
    if (!eff) continue;
    if (eff.capOverall !== undefined) overall = Math.min(overall, eff.capOverall);
    if (eff.capDimensions) {
      if (eff.capDimensions.component_fit !== undefined)
        component_fit = Math.min(component_fit, eff.capDimensions.component_fit);
      if (eff.capDimensions.data_completeness !== undefined)
        data_completeness = Math.min(data_completeness, eff.capDimensions.data_completeness);
      if (eff.capDimensions.format_quality !== undefined)
        format_quality = Math.min(format_quality, eff.capDimensions.format_quality);
      if (eff.capDimensions.layout_coherence !== undefined)
        layout_coherence = Math.min(layout_coherence, eff.capDimensions.layout_coherence);
    }
  }

  const baseFeedback = (raw.feedback ?? "").trim();
  const extraTagNote =
    detTags.length > 0 && !detTags.every((t) => llmTags.includes(t))
      ? ` [Probe verified: ${diags
          .filter((d) => d.visualTag && !llmTags.includes(d.visualTag))
          .map((d) => d.message)
          .join("; ")}]`
      : "";

  return {
    component_fit,
    data_completeness,
    format_quality,
    layout_coherence,
    overall,
    visual_issues,
    feedback: `${baseFeedback}${extraTagNote}`.trim(),
  };
}

export async function evaluateFixtureWithPipeline(
  input: TieredJudgeInput,
  options: TieredJudgeOptions,
): Promise<EnrichedJudgeScore> {
  const totalStart = Date.now();
  const baseRubric = buildJudgeSystemPrompt(input.rubricOverride, input.evalHints);
  const inputAudit = auditInputSpec({
    dataModel: input.dataModel,
    userInput: input.userInput,
    suggestion: input.suggestion,
    i18nConfig: input.i18nConfig,
  });

  let assessment: DeterministicAssessment | null = null;
  let rulesDurationMs = 0;
  if (input.probe) {
    const t0 = Date.now();
    assessment = evaluateDeterministic(
      {
        fixtureId: input.fixtureId,
        dsl: input.dsl,
        dataModel: input.dataModel,
        probe: input.probe,
        evalHints: input.evalHints,
        userInput: input.userInput,
        suggestion: input.suggestion,
        referenceDate: input.referenceDate,
        i18nConfig: input.i18nConfig,
        registeredComponents: input.registeredComponents,
        registeredActions: input.registeredActions,
        inputAudit,
      },
      {
        customRules: options.customRules,
        alwaysEscalateChartsToVlm: options.alwaysEscalateChartsToVlm,
      },
    );
    rulesDurationMs = Date.now() - t0;
  }

  const makeTiming = (llmMs: number) => ({
    probe: input.probe?.probeDurationMs,
    rules: rulesDurationMs,
    llm: llmMs,
    total: Date.now() - totalStart,
  });

  if (options.mode === "deterministic-only") {
    if (!assessment) {
      throw new Error(
        `deterministic-only mode requires a ProbeSnapshot for fixture "${input.fixtureId}"`,
      );
    }
    return {
      fixtureId: input.fixtureId,
      ...assessment.deterministicScore,
      visual_issues: assessment.visualIssues,
      screenshotPath: input.screenshotPath,
      degraded: false,
      evaluation_stage: "deterministic",
      diagnostics: assessment.diagnostics,
      input_audit: inputAudit,
      data_coverage_ratio: assessment.dataCoverageRatio,
      timings_ms: makeTiming(0),
    };
  }

  if (options.mode === "vlm-only") {
    const adapter = options.vlmAdapter;
    if (!adapter) throw new Error("vlm-only mode requires vlmAdapter");
    const llmStart = Date.now();
    const userText = buildGroundedUserText(input, null);
    const responseText = await adapter.invoke({
      fixtureId: input.fixtureId,
      systemPrompt: baseRubric,
      userText,
      screenshotPath: input.screenshotPath,
      stage: "vlm",
    });
    const raw = parseLlmJudgeResponse(responseText, input.fixtureId);
    return {
      fixtureId: input.fixtureId,
      component_fit: clamp(raw.component_fit, 0, 3),
      data_completeness: clamp(raw.data_completeness, 0, 3),
      format_quality: clamp(raw.format_quality, 0, 3),
      layout_coherence: clamp(raw.layout_coherence, 0, 3),
      overall: clamp(raw.overall, 0, 10),
      feedback: raw.feedback ?? "",
      visual_issues: normalizeVisualIssues(raw.visual_issues),
      screenshotPath: input.screenshotPath,
      degraded: input.screenshotPath === null,
      evaluation_stage: "vlm",
      diagnostics: assessment?.diagnostics,
      input_audit: inputAudit,
      data_coverage_ratio: assessment?.dataCoverageRatio,
      timings_ms: makeTiming(Date.now() - llmStart),
    };
  }

  if (assessment?.shouldShortCircuit) {
    return {
      fixtureId: input.fixtureId,
      ...assessment.deterministicScore,
      visual_issues: assessment.visualIssues,
      screenshotPath: input.screenshotPath,
      degraded: false,
      evaluation_stage: "deterministic",
      diagnostics: assessment.diagnostics,
      input_audit: inputAudit,
      data_coverage_ratio: assessment.dataCoverageRatio,
      timings_ms: makeTiming(0),
    };
  }

  const userText = buildGroundedUserText(input, assessment);
  const directToVlm =
    (!assessment || assessment.shouldEscalateToVlm) &&
    Boolean(input.screenshotPath) &&
    Boolean(options.vlmAdapter);

  if (directToVlm) {
    const llmStart = Date.now();
    const responseText = await options.vlmAdapter!.invoke({
      fixtureId: input.fixtureId,
      systemPrompt: baseRubric,
      userText,
      screenshotPath: input.screenshotPath,
      stage: "vlm",
    });
    const raw = parseLlmJudgeResponse(responseText, input.fixtureId);
    const calibrated = applyDeterministicGuardrails(raw, assessment);
    return {
      fixtureId: input.fixtureId,
      ...calibrated,
      screenshotPath: input.screenshotPath,
      degraded: input.screenshotPath === null,
      evaluation_stage: "vlm",
      diagnostics: assessment?.diagnostics,
      input_audit: inputAudit,
      data_coverage_ratio: assessment?.dataCoverageRatio,
      timings_ms: makeTiming(Date.now() - llmStart),
    };
  }

  const textAdapter = options.textAdapter ?? options.vlmAdapter;
  if (!textAdapter) {
    throw new Error("tiered mode requires textAdapter or vlmAdapter");
  }

  const llmStart = Date.now();
  const textResp = await textAdapter.invoke({
    fixtureId: input.fixtureId,
    systemPrompt: `${baseRubric}\n\n${TEXT_JUDGE_PREAMBLE}`,
    userText,
    screenshotPath: null,
    stage: "text-llm",
  });
  let llmMs = Date.now() - llmStart;
  const textRaw = parseLlmJudgeResponse(textResp, input.fixtureId);

  const escalateLowLayout = options.escalateOnLowLayoutScore ?? true;
  const l2VisualIssues = normalizeVisualIssues(textRaw.visual_issues);
  const shouldEscalateAfterL2 =
    Boolean(input.screenshotPath) &&
    Boolean(options.vlmAdapter) &&
    (textRaw.needs_visual_review === true ||
      (escalateLowLayout &&
        (clamp(textRaw.layout_coherence, 0, 3) <= 1 ||
          (l2VisualIssues.length > 0 && clamp(textRaw.layout_coherence, 0, 3) <= 2))));

  if (shouldEscalateAfterL2) {
    const vlmStart = Date.now();
    const vlmResp = await options.vlmAdapter!.invoke({
      fixtureId: input.fixtureId,
      systemPrompt: baseRubric,
      userText,
      screenshotPath: input.screenshotPath,
      stage: "vlm",
    });
    llmMs += Date.now() - vlmStart;
    const vlmRaw = parseLlmJudgeResponse(vlmResp, input.fixtureId);
    const calibrated = applyDeterministicGuardrails(vlmRaw, assessment);
    return {
      fixtureId: input.fixtureId,
      ...calibrated,
      screenshotPath: input.screenshotPath,
      degraded: false,
      evaluation_stage: "vlm",
      diagnostics: assessment?.diagnostics,
      input_audit: inputAudit,
      data_coverage_ratio: assessment?.dataCoverageRatio,
      timings_ms: makeTiming(llmMs),
    };
  }

  const calibrated = applyDeterministicGuardrails(textRaw, assessment);
  return {
    fixtureId: input.fixtureId,
    ...calibrated,
    screenshotPath: input.screenshotPath,
    degraded: false,
    evaluation_stage: "text-llm",
    diagnostics: assessment?.diagnostics,
    input_audit: inputAudit,
    data_coverage_ratio: assessment?.dataCoverageRatio,
    timings_ms: makeTiming(llmMs),
  };
}
