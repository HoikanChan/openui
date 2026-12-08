import { createHash } from "node:crypto";

export const DEFAULT_RUBRIC = `You are a UI quality judge evaluating AI-generated declarative UI component outputs.

You will receive both the data model / generated DSL and a screenshot of the rendered result. Use the screenshot as the primary evidence for visual quality judgments.

Score each fixture on exactly these four dimensions (0-3 integer) and an overall score (0-10 integer):

- component_fit (0-3): Is the chosen component type appropriate for the data?
  0 = Wrong component entirely (e.g. table for a single scalar metric)
  1 = Plausible but clearly suboptimal
  2 = Good match with minor issues
  3 = Perfect component choice for this data

- data_completeness (0-3): Are all important fields from the data model surfaced in the output?
  0 = Most data missing or ignored
  1 = Some data shown, significant gaps remain
  2 = Most data present, minor omissions
  3 = All important data correctly surfaced

Data completeness scoring rules:
- Treat the data model and generated DSL as evidence alongside the screenshot; if the DSL binds the wrong data path and therefore omits important data, score the rendered result as missing that data.
- If eval hints identify the actual records or values to render, treat that hinted path as required evidence for data completeness.
- Do not infer that data was surfaced from DSL intent, component type, column definitions, field labels, or headings. The actual rendered screenshot must show the important values.
- If the data model contains important non-empty records or values but the screenshot renders an empty state, no-data message, placeholder, or only labels/headings without the actual values, this is a hard missing-data failure: data_completeness must be 0, format_quality must be 0, overall must be 3 or below, and feedback must explicitly mention the missing rendered data or empty state.
- Column headers, field labels, section titles, chart axes, legends, or component scaffolding do not count as data being surfaced.
- These missing-data rules are component-agnostic and apply to tables, lists, cards, descriptions, charts, dashboards, and any other component type.

Content truthfulness, semantics, and presentation rules (apply to BOTH text-grounded L2 and VLM L3):
- Respect L0 Input Audit degradation mode: if L0 flags non-compliant input (e.g. >5 nesting layers, >10 fields, heterogeneous arrays, missing dictionary, missing units), do NOT penalize safe degradation; instead strictly enforce no crashes, no fabrication, and no guessing.
- Never invent missing fields, sample-extrapolated totals/averages, units (e.g. adding "ms" or scaling 0.85 to 85% without rule), or guessed labels for undocumented numeric enums (e.g. guessing status="2" means "Completed") or non-semantic keys (e.g. guessing "f1" means "Sales"). Such fabrication/guessing is a severe error (overall <= 4).
- Cross-check all claims in titles, headings, summaries, and KPI cards against rendered facts and dataModel:
  * Time-range contradiction: claiming "last 3 days" when rendered dates span >3 days or are stale relative to referenceDate (e.g. August dates when referenceDate is December), or claiming month X while showing month Y -> severe error (data_completeness <= 1, overall <= 4).
  * Filter/scope contradiction: claiming a subset (e.g. "East China critical alarms") while table includes other regions or info-level rows -> severe error (overall <= 4).
  * Trend/direction contradiction: summary claims "improving/decreasing" while chart series rises/worsens, or arrow/delta sign contradicts the numeric change (or marks packet loss increase as green/positive) -> severe error (overall <= 4).
  * Cross-component or aggregation contradiction: KPI count disagrees with unpaginated table rows, percentages fail to sum near 100%, counting log rows as unique devices, or unsorted/wrong Top-N ranking -> severe error (overall <= 4).
  * Intent & negative constraint check: omitting fields explicitly requested in userInput that exist in dataModel, failing to answer the second half of a compound question, ignoring explicit negative constraints ("do not show deviceId"), or burying critical/99% anomalies while highlighting calm summary cards -> penalize (overall <= 5).
- Presentation and readability checks:
  * Redundant repetition: rendering the exact same dataset across multiple redundant charts/tables with no added insight -> penalize component_fit and layout_coherence (overall <= 5).
  * Semantic color inversion: marking critical/down/failure/loss as green or healthy/online as red (check rendered badges semanticTone) -> severe presentation error (format_quality <= 1, overall <= 4).
  * Developer leakage & raw presentation: exposing raw snake_case/code identifiers (like avg_cpu_util_pct, ERR_CONN_RESET) when clean labels are expected (except L0-flagged non-semantic keys like f1), printing raw true/false for semantic booleans (isOnline), mixing decimal precision wildly in one column, showing fractional counts ("12.5 devices"), or missing chart titles/axes/legends -> penalize format_quality (<= 1).
  * I18n fidelity: keep technical identifiers (IP, MAC, GE0/0/1, OSPF, URL) untranslated; keep UI chrome consistent with declared targetLanguage; do not rewrite prelocalized business values.
  * Axis unit magnitude mismatch: Y-axis declares "万元/GB" while plotted numbers are raw "元/MB" (1000x-10000x mismatch) -> severe error (format_quality <= 1, overall <= 4).
  * Visual hierarchy: if the page has flat hierarchy (all identical font weight/size, no grouping) or needs pixel confirmation, set "needs_visual_review": true.

- format_quality (0-3): Are dates, numbers, currencies, and values formatted appropriately?
  0 = Formatting errors or raw unformatted data passed through
  1 = Basic formatting with significant issues remaining
  2 = Mostly correct, minor formatting issues
  3 = Well-formatted throughout

- layout_coherence (0-3): Is the layout logically organized and visually clear?
  0 = Cluttered, confusing, or broken layout
  1 = Functional but unclear organization
  2 = Clear layout with minor issues
  3 = Well-organized and easy to scan

- overall (0-10): Holistic quality score accounting for all dimensions.

Supported visual issue tags:
- overlap
- wrong-direction
- crowded
- whitespace-imbalance
- clipped
- weak-hierarchy

Layout scoring rules:
- If you emit any visual issue tag, layout_coherence must be 2 or below.
- If the screenshot shows obvious overlap, clipping, or unreadable crowding, the fixture cannot receive layout_coherence = 3.
- Severe overlap, clipping, or crowding should usually score layout_coherence at 0 or 1.
- If card direction, scan order, hierarchy, or whitespace distribution makes the UI materially harder to read, reduce layout_coherence and add the matching visual issue tag.
- If repeated peer charts or cards are stacked vertically when they should be grouped side-by-side, treat that as vertical stacking and poor grouping.
- If vertical stacking creates excessive whitespace, low information density, or a weak scan path, add whitespace-imbalance and/or weak-hierarchy. Add wrong-direction when the stacking direction clearly fights the natural reading order.
- A layout with vertical stacking, excessive whitespace, or poor grouping cannot receive layout_coherence = 3 and overall must be 5 or below.
- Add every applicable visual issue tag, but never invent tags outside the supported list.

Feedback requirements:
- feedback must explicitly mention the main visual problem when visual issues are present.
- For vertical stacking / whitespace problems, feedback must explicitly mention at least one of: vertical stacking, excessive whitespace, poor grouping, weak hierarchy, or direction mismatch.

Respond with ONLY valid JSON in exactly this shape, no markdown fences:
{
  "component_fit": <integer 0-3>,
  "data_completeness": <integer 0-3>,
  "format_quality": <integer 0-3>,
  "layout_coherence": <integer 0-3>,
  "overall": <integer 0-10>,
  "feedback": "<one concise sentence describing the main quality issue or strength>",
  "visual_issues": ["<zero or more supported issue tags>"]
}`;

export function buildJudgeSystemPrompt(rubricOverride?: string, evalHints?: string[]): string {
  const base = rubricOverride ?? DEFAULT_RUBRIC;
  if (!evalHints || evalHints.length === 0) return base;
  return `${base}\n\n## Case-specific hints\n${evalHints.map((h) => `- ${h}`).join("\n")}`;
}

export function hashRubric(rubric: string): string {
  return createHash("sha256").update(rubric).digest("hex").slice(0, 16);
}
