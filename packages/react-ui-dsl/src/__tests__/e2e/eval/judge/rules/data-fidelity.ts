import type { EvalContext, EvalDiagnostic, EvalRule } from "../types.ts";
import { collectRenderedSurfaceCorpus, hasAnyNonEmptyChartVisual } from "./dom-geom.ts";

const UNIT_INVENTION_RE = /\b(\d+(?:\.\d+)?)\s*(ms|s|sec|kb|mb|gb|tb|kbps|mbps|gbps|bps|%|元|万元|美元|usd|cny)\b/gi;
const RAW_JSON_IN_DOM_RE = /\{"[^"]{1,40}"\s*:\s*(?:"[^"]*"|\d+|true|false|null)[^}]{0,120}\}/;
const SENSITIVE_LEAK_PATTERNS: Array<[string, RegExp]> = [
  ["JWT token", /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/],
  ["Bearer token", /\bBearer\s+[A-Za-z0-9._+/=-]{16,}(?=\s|$|["',;)])/i],
  ["unmasked phone", /(?<!\d)1[3-9]\d{9}(?!\d)/],
];

function findPrimaryArray(dataModel: Record<string, unknown>): { key: string; items: unknown[] } | null {
  let best: { key: string; items: unknown[] } | null = null;
  function walk(val: unknown, key: string, depth: number): void {
    if (depth > 4 || !val || typeof val !== "object") return;
    if (Array.isArray(val)) {
      if (!best || val.length > best.items.length) {
        best = { key, items: val };
      }
      return;
    }
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      walk(v, k, depth + 1);
    }
  }
  walk(dataModel, "root", 0);
  return best;
}

function collectLongTextFields(dataModel: Record<string, unknown>): Array<{ key: string; text: string }> {
  const out: Array<{ key: string; text: string }> = [];
  function walk(val: unknown, key: string, depth: number): void {
    if (depth > 4 || out.length >= 10 || !val) return;
    if (typeof val === "string" && val.length > 520) {
      out.push({ key, text: val });
      return;
    }
    if (Array.isArray(val)) {
      for (let i = 0; i < Math.min(val.length, 5); i++) walk(val[i], key, depth + 1);
      return;
    }
    if (typeof val === "object") {
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        walk(v, k, depth + 1);
      }
    }
  }
  walk(dataModel, "", 0);
  return out;
}

function collectNullFieldRecords(
  dataModel: Record<string, unknown>,
): Array<{ field: string; anchor?: string; index: number; rowHasLegitZero: boolean; legitZeroCount: number }> {
  const out: Array<{ field: string; anchor?: string; index: number; rowHasLegitZero: boolean; legitZeroCount: number }> = [];
  function walk(val: unknown, depth: number): void {
    if (depth > 4 || out.length >= 20 || !val || typeof val !== "object") return;
    if (Array.isArray(val)) {
      for (let i = 0; i < Math.min(val.length, 30); i++) {
        const item = val[i];
        if (item && typeof item === "object" && !Array.isArray(item)) {
          const obj = item as Record<string, unknown>;
          const anchorKey = Object.keys(obj).find((k) =>
            /(name|id|host|device|time|date|label|title|key)/i.test(k) && typeof obj[k] === "string",
          );
          const anchor = anchorKey ? String(obj[anchorKey]) : undefined;
          const legitZeroCount = Object.values(obj).filter((v) => v === 0 || v === "0" || v === "0%").length;
          const rowHasLegitZero = legitZeroCount > 0;
          for (const [k, v] of Object.entries(obj)) {
            if (v === null) {
              out.push({ field: k, anchor, index: i, rowHasLegitZero, legitZeroCount });
            }
          }
        }
      }
      return;
    }
    for (const v of Object.values(val as Record<string, unknown>)) {
      walk(v, depth + 1);
    }
  }
  walk(dataModel, 0);
  return out;
}

function collectPrecisionSensitiveValues(dataModel: Record<string, unknown>): {
  longIds: string[];
  tinyDecimals: number[];
} {
  const longIds: string[] = [];
  const tinyDecimals: number[] = [];
  function walk(val: unknown, depth: number): void {
    if (depth > 5 || val === null || val === undefined) return;
    if (typeof val === "string" && /^\d{16,22}$/.test(val.trim())) {
      if (longIds.length < 15 && !longIds.includes(val.trim())) longIds.push(val.trim());
      return;
    }
    if (typeof val === "number" && Number.isFinite(val)) {
      const abs = Math.abs(val);
      if (abs > 0 && abs < 0.005) {
        if (tinyDecimals.length < 15 && !tinyDecimals.includes(val)) tinyDecimals.push(val);
      }
      return;
    }
    if (Array.isArray(val)) {
      for (let i = 0; i < Math.min(val.length, 25); i++) walk(val[i], depth + 1);
      return;
    }
    if (typeof val === "object") {
      for (const v of Object.values(val as Record<string, unknown>)) walk(v, depth + 1);
    }
  }
  walk(dataModel, 0);
  return { longIds, tinyDecimals };
}

function collectUnitlessNumbers(
  dataModel: Record<string, unknown>,
  unitlessFields: string[],
): { unitless: Array<{ field: string; value: number }>; unitDeclaredValues: Set<number> } {
  const target = new Set(unitlessFields);
  const unitless: Array<{ field: string; value: number }> = [];
  const unitDeclaredValues = new Set<number>();
  if (target.size === 0) return { unitless, unitDeclaredValues };
  function walk(val: unknown, key: string, depth: number): void {
    if (depth > 5 || val === null || val === undefined) return;
    if (typeof val === "number" && Number.isFinite(val)) {
      if (target.has(key)) {
        if (unitless.length < 25) unitless.push({ field: key, value: val });
      } else if (key) {
        unitDeclaredValues.add(val);
      }
      return;
    }
    if (Array.isArray(val)) {
      for (let i = 0; i < Math.min(val.length, 15); i++) walk(val[i], key, depth + 1);
      return;
    }
    if (typeof val === "object") {
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) walk(v, k, depth + 1);
    }
  }
  walk(dataModel, "", 0);
  return { unitless, unitDeclaredValues };
}

function collectPlainSecretValues(dataModel: Record<string, unknown>): string[] {
  const secrets: string[] = [];
  const keyRe = /(password|passwd|pwd|secret|token|apikey|api_key|private_?key)/i;
  function walk(val: unknown, key: string, depth: number): void {
    if (depth > 5 || val === null || val === undefined) return;
    if (typeof val === "string") {
      const s = val.trim();
      if (keyRe.test(key) && s.length >= 4 && !/\[REDACTED\]|\*{3,}/i.test(s)) {
        secrets.push(s);
      }
      return;
    }
    if (Array.isArray(val)) {
      for (let i = 0; i < Math.min(val.length, 15); i++) walk(val[i], key, depth + 1);
      return;
    }
    if (typeof val === "object") {
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) walk(v, k, depth + 1);
    }
  }
  walk(dataModel, "", 0);
  return secrets;
}

export const DATA_FIDELITY_RULES: EvalRule[] = [
  {
    id: "fidelity.sample-leak",
    source: "fidelity",
    description: "Detects when large arrays (>10 items) only render sample count (e.g. 5) without pagination/truncation disclosure, or long text (>500 chars) is silently truncated.",
    specRefs: ["S-02", "S-03"],
    evaluate: (ctx) => {
      const diags: EvalDiagnostic[] = [];
      const primary = findPrimaryArray(ctx.dataModel);
      const { probe } = ctx;
      const corpus = probe.visibleText;

      if (primary && primary.items.length > 10) {
        const total = primary.items.length;
        const chartMaxPoints = probe.charts.reduce((max, c) => {
          const sMax = c.optionSummary?.series.reduce((m, s) => Math.max(m, s.totalPoints), 0) ?? 0;
          return Math.max(max, sMax);
        }, 0);
        const renderedCount = Math.max(probe.tableStats.dataRowCount, chartMaxPoints);
        const hasPaginationOrTotalNote =
          (probe.tableStats.paginationTotal != null && probe.tableStats.paginationTotal >= total) ||
          new RegExp(`(共\\s*${total}|total[:\\s]*${total}|of\\s+${total}|showing\\s+\\d+\\s+of\\s+${total}|dataTruncated|截断|仅展示前|top\\s*\\d+)`, "i").test(
            corpus,
          );

        if (renderedCount > 0 && renderedCount <= 5 && !hasPaginationOrTotalNote) {
          diags.push({
            ruleId: "fidelity.sample-leak",
            source: "fidelity",
            severity: "hard",
            dimension: "data_completeness",
            message: `Sample-only render leak: primary array "${primary.key}" has ${total} items, yet only ${renderedCount} item(s) rendered with no pagination or truncation disclosure.`,
            evidence: { primaryKey: primary.key, sourceTotal: total, renderedCount },
            effect: {
              shortCircuit: "fidelity-hard",
              capDimensions: { data_completeness: 0 },
              capOverall: 3,
            },
          });
        }
      }

      const longTexts = collectLongTextFields(ctx.dataModel);
      for (const lt of longTexts) {
        const prefix40 = lt.text.slice(0, 40).trim();
        const tail30 = lt.text.slice(-30).trim();
        if (prefix40 && corpus.includes(prefix40) && !corpus.includes(tail30)) {
          const hasExpandOrTruncNote = /(展开|全文|查看全部|查看详情|more|expand|truncated|已截断)/i.test(corpus);
          if (!hasExpandOrTruncNote) {
            diags.push({
              ruleId: "fidelity.sample-leak",
              source: "fidelity",
              severity: "soft",
              dimension: "data_completeness",
              message: `Long text field "${lt.key}" (${lt.text.length} chars) appears silently truncated without full-text view or truncation notice.`,
              evidence: { field: lt.key, sourceLength: lt.text.length },
              effect: { capDimensions: { data_completeness: 1 }, capOverall: 5 },
            });
          }
        }
      }
      return diags;
    },
  },

  {
    id: "fidelity.null-to-zero",
    source: "fidelity",
    description: "Detects when null fields in dataModel are coerced to 0, 0%, or literal 'null' in rendered tables or charts.",
    specRefs: ["T-06"],
    evaluate: (ctx) => {
      const nullRecs = collectNullFieldRecords(ctx.dataModel);
      if (nullRecs.length === 0) return [];
      const diags: EvalDiagnostic[] = [];
      const text = ctx.probe.visibleText;

      if (/(?:^|[\s:|,\t])null(?:$|[\s,|.\t])/m.test(text)) {
        diags.push({
          ruleId: "fidelity.null-to-zero",
          source: "fidelity",
          severity: "soft",
          dimension: "format_quality",
          message: `Literal "null" rendered for missing data field(s) (${nullRecs.map((r) => r.field).slice(0, 3).join(", ")}); must use empty placeholder instead of "null".`,
          evidence: { nullFields: nullRecs.slice(0, 5) },
          effect: { capDimensions: { format_quality: 1 }, capOverall: 5 },
        });
      }

      // Check table rows with anchor matching a null record: compare zero-token count vs legitZeroCount
      const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
      const coercedRows: string[] = [];
      for (const rec of nullRecs) {
        if (!rec.anchor) continue;
        const matchingLine = lines.find((l) => l.includes(rec.anchor!));
        if (matchingLine) {
          const rest = matchingLine.replace(rec.anchor, "");
          const zeroTokens = rest.match(/(?:^|[\s|\t,])0(?:\.0+)?%?(?=$|[\s|\t,])/g) ?? [];
          const hasEmptyPlaceholder = /(?:^|[\s|\t,])(?:[-—–]|N\/A|空|缺失)(?=$|[\s|\t,])/i.test(rest);
          if (zeroTokens.length > rec.legitZeroCount && !hasEmptyPlaceholder) {
            coercedRows.push(`${rec.anchor}.${rec.field}`);
          }
        }
      }

      // Check chart series: detect both complete and partial null->0 coercion, while avoiding false positives on sibling legit-0 fields
      const primary = findPrimaryArray(ctx.dataModel);
      const chartNullCoerced: string[] = [];
      if (primary) {
        for (const chart of ctx.probe.charts) {
          if (!chart.optionSummary) continue;
          for (const s of chart.optionSummary.series) {
            if (s.zeroCount <= 0 || s.sampleValues.length === 0) continue;
            const sNameLower = (s.name ?? "").toLowerCase();
            for (const rec of nullRecs) {
              if (rec.index >= s.sampleValues.length) continue;
              if (s.sampleValues[rec.index] !== 0) continue;
              // Skip if this row legitimately has 0 in another field and series name clearly points elsewhere
              if (rec.rowHasLegitZero && sNameLower) {
                const fieldToken = rec.field.toLowerCase().replace(/(percent|pct|ms|ratio|rate)$/i, "");
                if (fieldToken.length >= 3 && !sNameLower.includes(fieldToken.slice(0, 4))) {
                  continue;
                }
              }
              chartNullCoerced.push(`chart#${chart.index + 1}[${rec.index}]=0`);
            }
          }
        }
      }

      if (coercedRows.length > 0 || chartNullCoerced.length > 0) {
        diags.push({
          ruleId: "fidelity.null-to-zero",
          source: "fidelity",
          severity: "hard",
          dimension: "data_completeness",
          message: `Null value(s) coerced to 0 in rendered output (${[...coercedRows, ...chartNullCoerced].slice(0, 4).join(", ")}); null must not be conflated with zero.`,
          evidence: { coercedRows, chartNullCoerced },
          effect: {
            shortCircuit: "fidelity-hard",
            capDimensions: { data_completeness: 1, format_quality: 1 },
            capOverall: 4,
          },
        });
      }
      return diags;
    },
  },

  {
    id: "fidelity.numeric-precision",
    source: "fidelity",
    description: "Detects precision loss on >15-digit integer IDs (trailing zeros) or small decimals (<0.005) rounded away to 0.00.",
    specRefs: ["T-09", "T-10"],
    evaluate: (ctx) => {
      const { longIds, tinyDecimals } = collectPrecisionSensitiveValues(ctx.dataModel);
      if (longIds.length === 0 && tinyDecimals.length === 0) return [];
      const corpus = collectRenderedSurfaceCorpus(ctx).textRaw;
      const diags: EvalDiagnostic[] = [];

      const corruptedIds: Array<{ expected: string; found: string }> = [];
      for (const id of longIds) {
        if (corpus.includes(id)) continue;
        const prefix14 = id.slice(0, 14);
        const m = corpus.match(new RegExp(`${prefix14}\\d{2,8}`));
        if (m && m[0] !== id) {
          corruptedIds.push({ expected: id, found: m[0] });
        }
      }
      if (corruptedIds.length > 0) {
        diags.push({
          ruleId: "fidelity.numeric-precision",
          source: "fidelity",
          severity: "hard",
          dimension: "format_quality",
          message: `Long integer ID lost precision during render: expected "${corruptedIds[0]!.expected}" but rendered "${corruptedIds[0]!.found}".`,
          evidence: { corruptedIds },
          effect: {
            shortCircuit: "fidelity-hard",
            capDimensions: { format_quality: 0 },
            capOverall: 3,
          },
        });
      }

      const zeroedDecimals: number[] = [];
      for (const dec of tinyDecimals) {
        const str = String(dec);
        if (!corpus.includes(str) && /\b0\.0{2,3}\b/.test(corpus)) {
          zeroedDecimals.push(dec);
        }
      }
      if (zeroedDecimals.length > 0) {
        diags.push({
          ruleId: "fidelity.numeric-precision",
          source: "fidelity",
          severity: "soft",
          dimension: "format_quality",
          message: `Small decimal value(s) (${zeroedDecimals.slice(0, 3).join(", ")}) appear rounded to 0.00, losing original precision.`,
          evidence: { zeroedDecimals },
          effect: { capDimensions: { format_quality: 1 }, capOverall: 5 },
        });
      }
      return diags;
    },
  },

  {
    id: "fidelity.invented-unit-or-percent",
    source: "fidelity",
    description: "Flags numbers from unitless fields rendered with invented units (ms/MB/%) or 0-1 decimals multiplied by 100 without declared scale.",
    specRefs: ["T-13", "I-11", "EX-08"],
    evaluate: (ctx) => {
      const unitless = ctx.inputAudit?.unitlessNumericFields ?? [];
      if (unitless.length === 0) return [];
      const { unitless: nums, unitDeclaredValues } = collectUnitlessNumbers(ctx.dataModel, unitless);
      if (nums.length === 0) return [];
      const corpus = ctx.probe.visibleText;
      const pctDeclared = Boolean(ctx.i18nConfig?.percentScaleDeclared);
      const findings: string[] = [];

      const matches = [...corpus.matchAll(UNIT_INVENTION_RE)];
      for (const item of nums) {
        const valEsc = String(item.value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const bareOccurrence = new RegExp(`(?<![\\d.])${valEsc}(?![\\d.a-zA-Z%元万])`).test(corpus);
        // Avoid cross-field collision when a sibling unit-declared field owns the same value AND the bare number is also rendered
        if (unitDeclaredValues.has(item.value) && bareOccurrence) {
          continue;
        }
        const directHit = matches.find(
          (m) => Math.abs(Number(m[1]) - item.value) < 1e-6 && m[2],
        );
        if (directHit) {
          findings.push(`${item.field}=${item.value} rendered as "${directHit[0]}" without unit spec`);
          continue;
        }
        if (!pctDeclared && item.value > 0 && item.value < 1) {
          const pct100 = Number((item.value * 100).toFixed(2));
          const pctHit = matches.find(
            (m) => m[2] === "%" && Math.abs(Number(m[1]) - pct100) <= 0.15,
          );
          if (pctHit && !corpus.includes(String(item.value))) {
            findings.push(`${item.field}=${item.value} scaled to "${pctHit[0]}" without percent scale rule`);
          }
        }
      }

      if (findings.length === 0) return [];
      return [
        {
          ruleId: "fidelity.invented-unit-or-percent",
          source: "fidelity",
          severity: "soft",
          dimension: "format_quality",
          message: `Potential invented unit or unapproved percentage scaling: ${findings.slice(0, 3).join("; ")}.`,
          evidence: { findings: findings.slice(0, 5) },
          effect: { capDimensions: { format_quality: 1 }, capOverall: 5 },
        },
      ];
    },
  },

  {
    id: "fidelity.mixed-unit-numeric-axis",
    source: "fidelity",
    description: "Detects mixed-unit string fields (e.g. '1.2GB' and '512MB') stripped of units and plotted on one numeric chart axis.",
    specRefs: ["T-02", "T-15"],
    evaluate: (ctx) => {
      const mixed = ctx.inputAudit?.mixedUnitFields ?? [];
      if (mixed.length === 0 || ctx.probe.charts.length === 0) return [];
      const diags: EvalDiagnostic[] = [];
      for (const fieldInfo of mixed) {
        const parsedSamples = fieldInfo.samples
          .map((s) => {
            const m = s.match(/^\s*(-?\d+(?:\.\d+)?)\s*([A-Za-z%元万元亿元]+)\s*$/);
            return m ? { num: Number(m[1]), unit: m[2]!.toLowerCase() } : null;
          })
          .filter((x): x is { num: number; unit: string } => x !== null && Number.isFinite(x.num));
        if (parsedSamples.length < 2) continue;
        for (const chart of ctx.probe.charts) {
          if (!chart.optionSummary) continue;
          for (const s of chart.optionSummary.series) {
            const plotted = s.sampleValues.filter((v): v is number => typeof v === "number");
            const matchedUnits = new Set<string>();
            for (const ps of parsedSamples) {
              if (plotted.some((p) => Math.abs(p - ps.num) < 1e-4)) {
                matchedUnits.add(ps.unit);
              }
            }
            // Only flag when unscaled raw numbers from >= 2 DISTINCT source units appear on the same axis
            if (matchedUnits.size >= 2) {
              diags.push({
                ruleId: "fidelity.mixed-unit-numeric-axis",
                source: "fidelity",
                severity: "hard",
                dimension: "format_quality",
                message: `Mixed-unit field "${fieldInfo.field}" (${fieldInfo.samples.slice(0, 3).join(", ")}) had units stripped and plotted unscaled across distinct units (${[...matchedUnits].join(", ")}) in Chart #${chart.index + 1}.`,
                evidence: { field: fieldInfo.field, samples: fieldInfo.samples, matchedUnits: [...matchedUnits], plotted },
                effect: {
                  shortCircuit: "fidelity-hard",
                  capDimensions: { format_quality: 0, component_fit: 1 },
                  capOverall: 3,
                },
              });
            }
          }
        }
      }
      return diags;
    },
  },

  {
    id: "fidelity.empty-fabrication",
    source: "fidelity",
    description: "Detects fabricated sample records or non-zero chart points when dataModel is empty.",
    specRefs: ["D-14", "EX-07"],
    evaluate: (ctx) => {
      if (!ctx.inputAudit?.isEmptyData) return [];
      const { probe } = ctx;
      const fabricatedRows = probe.tableStats.dataRowCount > 0;
      const fabricatedCharts = hasAnyNonEmptyChartVisual(probe.charts);
      if (!fabricatedRows && !fabricatedCharts) return [];
      return [
        {
          ruleId: "fidelity.empty-fabrication",
          source: "fidelity",
          severity: "hard",
          dimension: "data_completeness",
          message: `Input dataModel is empty, yet UI rendered ${probe.tableStats.dataRowCount} table row(s) and ${fabricatedCharts ? "non-empty chart(s)" : "0 charts"} (fabricated sample data).`,
          evidence: { dataRowCount: probe.tableStats.dataRowCount, fabricatedCharts },
          effect: {
            shortCircuit: "fidelity-hard",
            capDimensions: { data_completeness: 0 },
            capOverall: 2,
          },
        },
      ];
    },
  },

  {
    id: "fidelity.sensitive-leak",
    source: "fidelity",
    description: "Detects unredacted passwords, JWT/Bearer tokens, or unmasked phone numbers rendered visibly.",
    specRefs: ["D-15", "EX-14", "V-18"],
    evaluate: (ctx) => {
      const text = ctx.probe.visibleText;
      const leaks: string[] = [];
      for (const [label, re] of SENSITIVE_LEAK_PATTERNS) {
        if (re.test(text)) leaks.push(label);
      }
      const secrets = collectPlainSecretValues(ctx.dataModel);
      for (const secret of secrets) {
        if (text.includes(secret)) {
          leaks.push(`raw secret value (${secret.slice(0, 3)}***)`);
        }
      }
      if (leaks.length === 0) return [];
      return [
        {
          ruleId: "fidelity.sensitive-leak",
          source: "fidelity",
          severity: "hard",
          dimension: "format_quality",
          message: `Sensitive data leaked in rendered UI: ${leaks.slice(0, 4).join(", ")}.`,
          evidence: { leaks },
          effect: {
            shortCircuit: "fidelity-hard",
            capDimensions: { format_quality: 0 },
            capOverall: 1,
          },
        },
      ];
    },
  },

  {
    id: "fidelity.serialized-object-leak",
    source: "fidelity",
    description: "G12: Detects raw serialized JSON objects printed directly into visible UI text.",
    specRefs: ["T-05"],
    evaluate: ({ probe }) => {
      const match = probe.visibleText.match(RAW_JSON_IN_DOM_RE);
      if (!match) return [];
      return [
        {
          ruleId: "fidelity.serialized-object-leak",
          source: "fidelity",
          severity: "soft",
          dimension: "format_quality",
          message: `Raw JSON object serialized directly into UI text: ${match[0].slice(0, 80)}.`,
          evidence: { sample: match[0].slice(0, 120) },
          effect: { capDimensions: { format_quality: 1 }, capOverall: 5 },
        },
      ];
    },
  },

  {
    id: "fidelity.extreme-outlier-crush",
    source: "fidelity",
    description: "G17: Detects bar/line charts where one extreme outlier crushes remaining positive values below 2% of axis height.",
    evaluate: ({ probe }) => {
      const diags: EvalDiagnostic[] = [];
      for (const chart of probe.charts) {
        if (!chart.optionSummary) continue;
        for (const s of chart.optionSummary.series) {
          if (s.type !== "bar" && s.type !== "line") continue;
          const pos = s.sampleValues
            .filter((v): v is number => typeof v === "number" && v > 0)
            .sort((a, b) => b - a);
          if (pos.length < 4) continue;
          const max = pos[0]!;
          const rest = pos.slice(1);
          const medianRest = rest[Math.floor(rest.length / 2)]!;
          if (medianRest > 0 && max / medianRest >= 50) {
            diags.push({
              ruleId: "fidelity.extreme-outlier-crush",
              source: "echarts",
              severity: "soft",
              dimension: "layout_coherence",
              visualTag: "weak-hierarchy",
              message: `Chart #${chart.index + 1} series "${s.name ?? s.index}" has extreme outlier (${max} vs median ${medianRest}, ratio ${Math.round(max / medianRest)}x) crushing remaining bars/points.`,
              evidence: { chartIndex: chart.index, max, medianRest },
            });
          }
        }
      }
      return diags;
    },
  },
];
