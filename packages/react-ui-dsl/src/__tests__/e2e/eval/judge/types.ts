import type { JudgeScore, VisualIssueTag } from "../types.ts";

export type DiagnosticSeverity = "hard" | "soft" | "info";

export type DiagnosticDimension =
  | "data_accuracy"
  | "intent_fulfillment"
  | "visual_layout";

export type DiagnosticSource =
  | "input"
  | "fidelity"
  | "content"
  | "i18n"
  | "dom"
  | "echarts"
  | "ava"
  | "geometry"
  | "boundary"
  | "console";

export interface RuleEffect {
  /** Hard-short-circuit the pipeline without calling LLM/VLM. */
  shortCircuit?: "crash" | "missing-data" | "dirty-chart" | "fidelity-hard";
  /** Cap overall score (0-10) when this diagnostic is emitted. */
  capOverall?: number;
  /** Cap individual dimension scores (0-3) when this diagnostic is emitted. */
  capDimensions?: Partial<Record<DiagnosticDimension, number>>;
  /** Request L3 VLM escalation when not short-circuited. */
  escalateVlm?: boolean;
}

export interface EvalDiagnostic {
  ruleId: string;
  source: DiagnosticSource;
  severity: DiagnosticSeverity;
  dimension: DiagnosticDimension;
  visualTag?: VisualIssueTag;
  message: string;
  evidence?: Record<string, unknown>;
  effect?: RuleEffect;
}

export interface RectBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface TextBox extends RectBox {
  text: string;
  role?: "axis" | "label" | "legend" | "title" | "dom" | "unknown";
}

export interface ChartSeriesSummary {
  index: number;
  type: string;
  name?: string;
  color?: string;
  yAxisIndex?: number;
  totalPoints: number;
  validNumericPoints: number;
  nullOrNaNPoints: number;
  nonNumericStringSamples: string[];
  zeroCount: number;
  negativeCount: number;
  distinctValueCount: number;
  minValue: number | null;
  maxValue: number | null;
  sumValue: number;
  sampleValues: Array<number | string | null>;
}

export interface ChartAxisSummary {
  axis: "x" | "y";
  type: string;
  name?: string;
  categories: string[];
  /** Full un-sliced category count when categories.length > 60. */
  categoryCount?: number;
  hasExplicitNonZeroMin: boolean;
  explicitMin?: number;
  labelRotate?: number;
  hasFormatter: boolean;
}

export interface ChartOptionSummary {
  titleText?: string;
  hasLegend: boolean;
  legendItemCount: number;
  legendTexts?: string[];
  series: ChartSeriesSummary[];
  axes: ChartAxisSummary[];
  hasTooltip: boolean;
}

export interface ChartProbeData {
  index: number;
  renderer: "canvas" | "svg" | "unknown";
  width: number;
  height: number;
  hasEChartsInstance: boolean;
  ariaLabel?: string;
  optionSummary?: ChartOptionSummary;
  zrStats?: {
    displayCount: number;
    dataGraphicCount: number;
    lineGraphicCount?: number;
    symbolGraphicCount?: number;
    barGraphicCount?: number;
    sectorGraphicCount?: number;
    renderedAxisTicks?: string[];
    textBoxes: TextBox[];
  };
  svgStats?: {
    graphicCount: number;
    textBoxes: TextBox[];
  };
  canvasStats?: {
    nonEmptyPixelRatio: number;
    sampledPixels: number;
    width: number;
    height: number;
  };
}

export interface HorizontalOverflowSample {
  tag: string;
  className: string;
  scrollWidth: number;
  clientWidth: number;
  overflowPx: number;
}

export interface VerticalStackMetrics {
  peerCount: number;
  stackedVertically: boolean;
  containerWidth: number;
  avgWidthRatio: number;
  rightWhitespaceRatio: number;
}

export interface TableColumnProbe {
  header: string;
  nonEmptyCount: number;
  /** Number of cells showing explicit standard missing-value placeholders like '-' or '—'. */
  placeholderCount?: number;
  /** Number of truly blank cells (empty string, neither value nor '-' placeholder). */
  blankCount?: number;
  totalCells: number;
  widthPx: number;
  textAligns: string[];
  sampleValues: string[];
}

export interface TableInstanceProbe {
  index: number;
  dataRowCount: number;
  hasEmptyState: boolean;
  emptyStateText?: string;
  headers: string[];
}

export interface SplitValueUnitProbe {
  text: string;
  valuePart: string;
  unitPart: string;
  deltaY: number;
}

export interface BadgeProbe {
  text: string;
  color: string;
  backgroundColor: string;
  semanticTone: "green" | "red" | "amber" | "blue" | "neutral" | "unknown";
}

export interface TruncatedTextProbe {
  text: string;
  hasTitleAttr: boolean;
  widthPx: number;
  scrollWidthPx: number;
}

export interface LowContrastProbe {
  text: string;
  contrastRatio: number;
  color: string;
  backgroundColor: string;
}

export interface LayoutAnomalyProbe {
  cardCount?: number;
  orphanGridRows: number;
  maxSiblingHeightRatio: number;
  emptyCardShellCount: number;
  duplicateBlockTexts: string[];
  overloadedCardFieldCounts: number[];
  squishedTableColumns: Array<{ header: string; widthPx: number; avgLineCount: number }>;
  squeezedSideBySideTables?: Array<{
    columnCount: number;
    widthPx: number;
    rootWidthPx: number;
    siblingCount: number;
  }>;
  splitValueUnits?: SplitValueUnitProbe[];
  unregisteredFragments: string[];
  actionButtonTexts: string[];
  flatTypography?: boolean;
}

export interface ProbeSnapshot {
  fixtureId: string;
  containerRect: { width: number; height: number };
  hasRenderError: boolean;
  renderErrorText?: string;
  visibleText: string;
  visibleTextLength: number;
  textNodes: TextBox[];
  tableStats: {
    tableCount: number;
    dataRowCount: number;
    emptyStateCount: number;
    emptyStateTexts: string[];
    tables?: TableInstanceProbe[];
    columns?: TableColumnProbe[];
    paginationTotal?: number | null;
  };
  mediaStats?: {
    imageCount: number;
    loadedImageCount: number;
    brokenImageCount: number;
    interactiveControlCount: number;
    largeSvgCount?: number;
  };
  badges?: BadgeProbe[];
  truncatedTexts?: TruncatedTextProbe[];
  lowContrastSamples?: LowContrastProbe[];
  layoutAnomalies?: LayoutAnomalyProbe;
  emptyIndicatorTexts: string[];
  horizontalOverflows: HorizontalOverflowSample[];
  verticalStackMetrics: VerticalStackMetrics | null;
  charts: ChartProbeData[];
  consoleWarnings: string[];
  pageErrors: string[];
  probeDurationMs: number;
}

export interface I18nConfig {
  mode?: "prelocalized" | "suggestion" | "unspecified";
  targetLanguage?: "zh" | "en" | string;
  locale?: string;
  percentScaleDeclared?: boolean;
  unitRules?: string[];
  enumDictionaries?: Record<string, Record<string, string>>;
}

export interface InputViolationTag {
  code: string;
  specRef: string;
  level: "M1" | "M2" | "M3";
  summary: string;
  details?: Record<string, unknown>;
}

export interface InputAuditResult {
  compliant: boolean;
  degradeMode: boolean;
  violations: InputViolationTag[];
  payloadBytes: number;
  maxNestingDepth: number;
  maxObjectFieldCount: number;
  largestArrayLength: number;
  isEmptyData: boolean;
  ambiguousFields: string[];
  unitlessNumericFields: string[];
  undocumentedEnumFields: Array<{ field: string; values: string[] }>;
  mixedUnitFields: Array<{ field: string; samples: string[] }>;
  sensitiveFields: string[];
  techIdentifiers: string[];
}

export interface RenderedFacts {
  detectedDateRange: { min: string; max: string; spanDays: number; sampleCount: number } | null;
  ungroundedNumbers: string[];
  renderedRowCount: number;
  sourcePrimaryArrayLength: number | null;
  summaryBlock: string;
}

export type EvalJudgeMode = "tiered" | "vlm-only" | "deterministic-only";

export type EvaluationStage = "deterministic" | "text-llm" | "vlm" | "gate-failed";

export interface EvalTimingsMs {
  probe?: number;
  rules?: number;
  llm?: number;
  total: number;
}

export interface EvalContext {
  fixtureId: string;
  dsl: string;
  dataModel: Record<string, unknown>;
  probe: ProbeSnapshot;
  evalHints?: string[];
  userInput?: string;
  suggestion?: string;
  referenceDate?: string;
  i18nConfig?: I18nConfig;
  registeredComponents?: string[];
  registeredActions?: string[];
  inputAudit?: InputAuditResult;
}

/** Backwards-compatible alias for EvalContext. */
export type RuleContext = EvalContext;

export interface EvalRule {
  id: string;
  source: DiagnosticSource;
  description: string;
  specRefs?: string[];
  evaluate: (ctx: EvalContext) => EvalDiagnostic[];
}

export interface DeterministicAssessment {
  inputAudit: InputAuditResult;
  renderedFacts: RenderedFacts;
  diagnostics: EvalDiagnostic[];
  hardDiagnostics: EvalDiagnostic[];
  softDiagnostics: EvalDiagnostic[];
  visualIssues: VisualIssueTag[];
  shouldShortCircuit: boolean;
  shouldEscalateToVlm: boolean;
  escalationReasons: string[];
  deterministicScore: {
    data_accuracy: number;
    intent_fulfillment: number;
    visual_layout: number;
    overall: number;
    feedback: string;
  };
  dataCoverageRatio: number | null;
  renderedEvidenceSummary: string;
}

export interface LlmJudgeRequest {
  fixtureId: string;
  systemPrompt: string;
  userText: string;
  screenshotPath: string | null;
  stage: "text-llm" | "vlm";
}

export interface LlmJudgeAdapter {
  readonly modelId: string;
  invoke(request: LlmJudgeRequest): Promise<string>;
}

export interface TieredJudgeInput {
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
}

export interface TieredJudgeOptions {
  mode: EvalJudgeMode;
  textAdapter?: LlmJudgeAdapter;
  vlmAdapter?: LlmJudgeAdapter;
  customRules?: EvalRule[];
  /** Enable L3 VLM screenshot escalation in tiered mode. Defaults to false (no-VLM L1+L2 pipeline). */
  enableVlmEscalation?: boolean;
  alwaysEscalateChartsToVlm?: boolean;
  escalateOnLowLayoutScore?: boolean;
}

export type EnrichedJudgeScore = JudgeScore & {
  evaluation_stage?: EvaluationStage;
  diagnostics?: EvalDiagnostic[];
  input_audit?: InputAuditResult;
  timings_ms?: EvalTimingsMs;
  data_coverage_ratio?: number | null;
};
