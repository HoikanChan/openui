import type { VisualIssueTag } from "../types.ts";
import { VISUAL_ISSUE_TAGS } from "../types.ts";
import { buildJudgeSystemPrompt } from "./rubric.ts";
import { auditInputSpec, computeWeightedOverall, evaluateDeterministic } from "./rules/index.ts";
import type {
  DeterministicAssessment,
  EnrichedJudgeScore,
  EvalDiagnostic,
  TieredJudgeInput,
  TieredJudgeOptions,
} from "./types.ts";

interface RawLlmJudgeResponse {
  data_accuracy: number;
  intent_fulfillment: number;
  visual_layout: number;
  overall: number;
  feedback: string;
  visual_issues?: unknown;
  needs_visual_review?: boolean;
}

const TEXT_JUDGE_PREAMBLE = `
[无 VLM 探针证据模式]
你正在基于 Chromium 真实渲染采集的运行时证据进行评判（DOM 可见文本、每张表的行列与空列/占位符统计、卡片数量、数值单位折行检测、ECharts getOption() 序列与坐标轴、ZRender 实际图形数量）。
请严格遵守：
- 以“Rendered Runtime Evidence”为唯一渲染事实，不要因为 DSL 写了某字段就假定页面显示了。
- [INFO] 提示为非阻断参考，结合业务上下文核实即可。
- 严格执行 50/35/15 权重与核心短板熔断（data_accuracy <= 1 时总分 <= 3；intent_fulfillment == 0 时总分 <= 3）。
- feedback 必须用简洁中文，只直接说错误点；无错则只写“无明显问题”。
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
  data_accuracy: number;
  intent_fulfillment: number;
  visual_layout: number;
  overall: number;
  visual_issues: VisualIssueTag[];
  feedback: string;
} {
  let data_accuracy = clamp(raw.data_accuracy, 0, 3);
  let intent_fulfillment = clamp(raw.intent_fulfillment, 0, 3);
  let visual_layout = clamp(raw.visual_layout, 0, 3);
  let overall = clamp(raw.overall, 0, 10);
  const llmTags = normalizeVisualIssues(raw.visual_issues);
  const detTags = assessment?.visualIssues ?? [];
  const visual_issues = mergeTags(llmTags, detTags);

  if (visual_issues.length > 0 && visual_layout > 2) {
    visual_layout = 2;
  }

  const diags: EvalDiagnostic[] = assessment?.diagnostics ?? [];
  for (const d of diags) {
    const eff = d.effect;
    if (!eff) continue;
    if (eff.capOverall !== undefined) overall = Math.min(overall, eff.capOverall);
    if (eff.capDimensions) {
      if (eff.capDimensions.data_accuracy !== undefined)
        data_accuracy = Math.min(data_accuracy, eff.capDimensions.data_accuracy);
      if (eff.capDimensions.intent_fulfillment !== undefined)
        intent_fulfillment = Math.min(intent_fulfillment, eff.capDimensions.intent_fulfillment);
      if (eff.capDimensions.visual_layout !== undefined)
        visual_layout = Math.min(visual_layout, eff.capDimensions.visual_layout);
    }
  }

  // Enforce core weakness gating (木桶短板熔断) so severe data/intent defects can never score 6-7+
  const gatedCeiling = computeWeightedOverall({
    data_accuracy,
    intent_fulfillment,
    visual_layout,
  });
  if (data_accuracy === 0) overall = Math.min(overall, 1);
  else if (data_accuracy === 1) overall = Math.min(overall, 3);
  if (intent_fulfillment === 0) overall = Math.min(overall, 3);
  else if (intent_fulfillment === 1) overall = Math.min(overall, 5);
  // Prevent LLM overall from drifting wildly above the gated weighted score
  overall = Math.min(overall, Math.min(10, gatedCeiling + 1));

  const baseFeedback = (raw.feedback ?? "").trim();
  const unmentionedDiags = diags.filter(
    (d) =>
      d.severity !== "info" &&
      ((d.visualTag && !llmTags.includes(d.visualTag)) || d.effect?.capOverall !== undefined),
  );
  const extraTagNote =
    unmentionedDiags.length > 0 && baseFeedback === "无明显问题"
      ? unmentionedDiags.map((d) => d.message).join("；")
      : unmentionedDiags.length > 0 && !detTags.every((t) => llmTags.includes(t))
        ? `；[探针检出] ${unmentionedDiags
            .filter((d) => d.visualTag && !llmTags.includes(d.visualTag))
            .map((d) => d.message)
            .join("；")}`
        : "";

  return {
    data_accuracy,
    intent_fulfillment,
    visual_layout,
    overall,
    visual_issues,
    feedback: `${baseFeedback === "无明显问题" && extraTagNote ? "" : baseFeedback}${extraTagNote}`.trim() || "无明显问题",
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
  const enableVlm = options.enableVlmEscalation === true;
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
        enableVlmEscalation: enableVlm,
        alwaysEscalateChartsToVlm: enableVlm && options.alwaysEscalateChartsToVlm,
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
      data_accuracy: clamp(raw.data_accuracy, 0, 3),
      intent_fulfillment: clamp(raw.intent_fulfillment, 0, 3),
      visual_layout: clamp(raw.visual_layout, 0, 3),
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
    enableVlm &&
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
    enableVlm &&
    Boolean(input.screenshotPath) &&
    Boolean(options.vlmAdapter) &&
    (textRaw.needs_visual_review === true ||
      (escalateLowLayout &&
        (clamp(textRaw.visual_layout, 0, 3) <= 1 ||
          (l2VisualIssues.length > 0 && clamp(textRaw.visual_layout, 0, 3) <= 2))));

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
