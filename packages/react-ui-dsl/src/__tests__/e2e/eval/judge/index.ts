import { createHash } from "node:crypto";
import type { JudgeScore } from "../types.ts";
import { computeJudgeCacheKey, readJudgeCache, writeJudgeCache } from "./cache.ts";
import { invokeRunner, resolveModel, resolveRunnerType, resolveTextModel } from "./llm.ts";
import { buildGroundedUserText, evaluateFixtureWithPipeline } from "./pipeline.ts";
import { buildJudgeSystemPrompt } from "./rubric.ts";
import type {
  EvalJudgeMode,
  EvalRule,
  I18nConfig,
  LlmJudgeAdapter,
  ProbeSnapshot,
} from "./types.ts";

export { clearJudgeCache, computeJudgeCacheKey, readJudgeCache, writeJudgeCache } from "./cache.ts";
export { invokeRunner, resolveModel, resolveRunnerType, resolveTextModel } from "./llm.ts";
export type { JudgeRunnerType, RunnerInput } from "./llm.ts";
export {
  buildGroundedUserText,
  evaluateFixtureWithPipeline,
  normalizeVisualIssues,
  parseLlmJudgeResponse,
} from "./pipeline.ts";
export {
  captureAndProbeFixtures,
  type CaptureAndProbeOptions,
  type FixtureCaptureAndProbeResult,
} from "./probe.ts";
export { buildJudgeSystemPrompt, DEFAULT_RUBRIC, hashRubric } from "./rubric.ts";
export {
  auditInputSpec,
  AVA_RULES,
  buildRenderedEvidenceSummary,
  collectRenderedSurfaceCorpus,
  computeDataCoverage,
  computeWeightedOverall,
  CONTENT_AND_I18N_RULES,
  DATA_FIDELITY_RULES,
  DEFAULT_RULES,
  detectTextClipping,
  detectTextOverlaps,
  DOM_GEOM_RULES,
  evaluateDeterministic,
  extractRenderedFacts,
  extractSalientDataTokens,
  getChartTextBoxes,
  hasAnyNonEmptyChartVisual,
  isTechnicalIdentifier,
  rectIntersectionArea,
} from "./rules/index.ts";
export type * from "./types.ts";

export interface JudgeInput {
  fixtureId: string;
  dsl: string;
  dataModel: Record<string, unknown>;
  screenshotPath: string | null;
  probe?: ProbeSnapshot | null;
  rubricOverride?: string;
  evalHints?: string[];
  userInput?: string;
  suggestion?: string;
  referenceDate?: string;
  i18nConfig?: I18nConfig;
  registeredComponents?: string[];
  registeredActions?: string[];
  mode?: EvalJudgeMode;
  customRules?: EvalRule[];
}

export function resolveJudgeMode(override?: EvalJudgeMode): EvalJudgeMode {
  if (override) return override;
  const raw = process.env["EVAL_JUDGE_MODE"]?.trim().toLowerCase();
  if (raw === "vlm-only" || raw === "deterministic-only" || raw === "tiered") return raw;
  return "tiered";
}

function hashProbe(probe: ProbeSnapshot | null | undefined): string {
  if (!probe) return "no-probe";
  const { probeDurationMs: _ignored, ...stable } = probe;
  return createHash("sha256").update(JSON.stringify(stable)).digest("hex").slice(0, 16);
}

export async function judgeFixture(input: JudgeInput): Promise<JudgeScore> {
  const mode = resolveJudgeMode(input.mode);
  const enableVlmEscalation = process.env["EVAL_ENABLE_VLM_ESCALATION"] === "1";
  const systemPrompt = buildJudgeSystemPrompt(input.rubricOverride, input.evalHints);
  const runnerType = resolveRunnerType();
  const vlmModel = resolveModel(runnerType);
  const textModel = resolveTextModel(runnerType);
  const usesVlm = mode === "vlm-only" || (mode === "tiered" && enableVlmEscalation);
  const judgeModelKey =
    mode === "deterministic-only"
      ? "deterministic-v3"
      : usesVlm
        ? `${textModel}|${vlmModel}|v3`
        : `${textModel}|no-vlm-v3`;
  const bypassCache = process.env["EVAL_NO_CACHE"] === "1";

  const customRuleSig = input.customRules?.length
    ? `|custom=${createHash("sha256")
        .update(
          input.customRules
            .map((r) => `${r.id}:${r.description}:${r.evaluate.toString()}`)
            .sort()
            .join("|"),
        )
        .digest("hex")
        .slice(0, 16)}`
    : "";
  const cacheKey = computeJudgeCacheKey({
    dsl: input.dsl,
    userText: buildGroundedUserText(input, null),
    screenshotPath: usesVlm ? input.screenshotPath : null,
    rubricText: systemPrompt,
    judgeModel: `${judgeModelKey}${customRuleSig}`,
    mode,
    probeHash: hashProbe(input.probe),
  });

  if (!bypassCache) {
    const cached = readJudgeCache(cacheKey);
    if (cached) {
      console.log(`[judge] Cache hit for ${input.fixtureId}`);
      return cached;
    }
  }

  const textAdapter: LlmJudgeAdapter = {
    modelId: textModel,
    invoke: (req) =>
      invokeRunner(runnerType, {
        systemPrompt: req.systemPrompt,
        userText: req.userText,
        screenshotPath: null,
        fixtureId: req.fixtureId,
        modelOverride: textModel,
      }),
  };

  const vlmAdapter: LlmJudgeAdapter = {
    modelId: vlmModel,
    invoke: (req) =>
      invokeRunner(runnerType, {
        systemPrompt: req.systemPrompt,
        userText: req.userText,
        screenshotPath: req.screenshotPath,
        fixtureId: req.fixtureId,
        modelOverride: vlmModel,
      }),
  };

  const score = await evaluateFixtureWithPipeline(
    {
      fixtureId: input.fixtureId,
      dsl: input.dsl,
      dataModel: input.dataModel,
      screenshotPath: input.screenshotPath,
      probe: input.probe,
      rubricOverride: input.rubricOverride,
      evalHints: input.evalHints,
      userInput: input.userInput,
      suggestion: input.suggestion,
      referenceDate: input.referenceDate,
      i18nConfig: input.i18nConfig,
      registeredComponents: input.registeredComponents,
      registeredActions: input.registeredActions,
    },
    {
      mode,
      textAdapter,
      vlmAdapter,
      customRules: input.customRules,
      enableVlmEscalation,
      alwaysEscalateChartsToVlm: enableVlmEscalation && process.env["EVAL_ALWAYS_ESCALATE_CHARTS"] === "1",
    },
  );

  if (!bypassCache) {
    writeJudgeCache(cacheKey, score);
  }

  return score;
}

function resolveConcurrency(totalInputs: number): number {
  const raw = process.env["EVAL_JUDGE_CONCURRENCY"];
  const parsed = raw === undefined ? 6 : Number(raw);
  const safe = Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 6;
  return Math.max(1, Math.min(safe, totalInputs));
}

export async function judgeFixtures(
  inputs: JudgeInput[],
  onProgress?: (done: number, total: number) => void,
): Promise<JudgeScore[]> {
  if (inputs.length === 0) return [];

  const concurrency = resolveConcurrency(inputs.length);
  const results: JudgeScore[] = new Array(inputs.length);
  let cursor = 0;
  let completed = 0;

  async function worker(): Promise<void> {
    while (true) {
      const i = cursor++;
      if (i >= inputs.length) return;
      results[i] = await judgeFixture(inputs[i]!);
      completed++;
      onProgress?.(completed, inputs.length);
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return results;
}

export async function judgeFixturesIncremental(
  inputs: JudgeInput[],
  onFixtureComplete: (score: JudgeScore, done: number, total: number) => Promise<void>,
  onProgress?: (done: number, total: number) => void,
): Promise<JudgeScore[]> {
  if (inputs.length === 0) return [];

  const concurrency = resolveConcurrency(inputs.length);
  const results: JudgeScore[] = new Array(inputs.length);
  let cursor = 0;
  let completed = 0;

  async function worker(): Promise<void> {
    while (true) {
      const i = cursor++;
      if (i >= inputs.length) return;
      const score = await judgeFixture(inputs[i]!);
      results[i] = score;
      completed++;
      onProgress?.(completed, inputs.length);
      await onFixtureComplete(score, completed, inputs.length);
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return results;
}

export function makeFailedFixtureScore(
  fixtureId: string,
  screenshotPath: string | null,
  failureReason: string | undefined,
): JudgeScore {
  const reason = failureReason?.trim() ? failureReason.trim() : "解析或渲染失败";
  return {
    fixtureId,
    data_accuracy: 0,
    intent_fulfillment: 0,
    visual_layout: 0,
    overall: 0,
    feedback: `[渲染门禁失败] ${reason}`,
    visual_issues: [],
    screenshotPath,
    degraded: false,
  };
}
