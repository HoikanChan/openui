import type { EvalContext, EvalDiagnostic, EvalRule } from "../types.ts";
import { collectRenderedSurfaceCorpus, hasAnyNonEmptyChartVisual } from "./dom-geom.ts";

const UNIT_INVENTION_RE = /\b(\d+(?:\.\d+)?)\s*(ms|s|sec|kb|mb|gb|tb|kbps|mbps|gbps|bps|%|元|万元|美元|usd|cny)\b/gi;
const RAW_JSON_IN_DOM_RE = /\{"[^"]{1,40}"\s*:\s*(?:"[^"]*"|\d+|true|false|null)[^}]{0,120}\}/;
const SENSITIVE_LEAK_PATTERNS: Array<[string, RegExp]> = [
  ["JWT token", /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/],
  ["Bearer token", /\bBearer\s+[A-Za-z0-9._+/=-]{16,}(?=\s|$|["',;)])/i],
];
const PHONE_KEY_RE = /(phone|mobile|tel|contact|cell)/i;
const PHONE_VALUE_RE = /^1[3-9]\d{9}$/;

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

function collectPlainSecretValues(dataModel: Record<string, unknown>): { secrets: string[]; phones: string[] } {
  const secrets: string[] = [];
  const phones: string[] = [];
  const keyRe = /(password|passwd|pwd|secret|token|apikey|api_key|private_?key)/i;
  function walk(val: unknown, key: string, depth: number): void {
    if (depth > 5 || val === null || val === undefined) return;
    if (typeof val === "string") {
      const s = val.trim();
      if (keyRe.test(key) && s.length >= 4 && !/\[REDACTED\]|\*{3,}/i.test(s)) {
        secrets.push(s);
      } else if (PHONE_KEY_RE.test(key) && PHONE_VALUE_RE.test(s)) {
        phones.push(s);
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
  return { secrets, phones };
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
          const isSevereLeak = total >= 20;
          diags.push({
            ruleId: "fidelity.sample-leak",
            source: "fidelity",
            severity: isSevereLeak ? "hard" : "soft",
            dimension: "data_accuracy",
            message: `数组 "${primary.key}" 共 ${total} 条，但仅渲染了 ${renderedCount} 条且无分页或截断说明`,
            evidence: { primaryKey: primary.key, sourceTotal: total, renderedCount },
            effect: isSevereLeak
              ? {
                  shortCircuit: "fidelity-hard",
                  capDimensions: { data_accuracy: 0 },
                  capOverall: 2,
                }
              : {
                  capDimensions: { data_accuracy: 1 },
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
              dimension: "data_accuracy",
              message: `长文本字段 "${lt.key}"（${lt.text.length}字）被静默截断且无展开/截断提示`,
              evidence: { field: lt.key, sourceLength: lt.text.length },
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
          dimension: "data_accuracy",
          message: `缺失字段（${nullRecs.map((r) => r.field).slice(0, 3).join(", ")}）直接渲染了字面量 "null"，未使用标准占位符 "-"`,
          evidence: { nullFields: nullRecs.slice(0, 5) },
          effect: { capDimensions: { data_accuracy: 1 }, capOverall: 3 },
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
          dimension: "data_accuracy",
          message: `空值 null 被错误强转为 0（${[...coercedRows, ...chartNullCoerced].slice(0, 4).join(", ")}），应使用标准占位符 "-"`,
          evidence: { coercedRows, chartNullCoerced },
          effect: {
            shortCircuit: "fidelity-hard",
            capDimensions: { data_accuracy: 0 },
            capOverall: 2,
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
          dimension: "data_accuracy",
          message: `长整型 ID 丢失精度：原始 "${corruptedIds[0]!.expected}"，实际渲染 "${corruptedIds[0]!.found}"`,
          evidence: { corruptedIds },
          effect: {
            shortCircuit: "fidelity-hard",
            capDimensions: { data_accuracy: 0 },
            capOverall: 2,
          },
        });
      }

      const zeroedDecimals: number[] = [];
      for (const dec of tinyDecimals) {
        const str = String(dec);
        const pctStr2 = `${Number((Math.abs(dec) * 100).toFixed(2))}%`;
        const pctStr3 = `${Number((Math.abs(dec) * 100).toFixed(3))}%`;
        if (
          !corpus.includes(str) &&
          !corpus.includes(pctStr2) &&
          !corpus.includes(pctStr3) &&
          /\b0\.0{2,3}\b/.test(corpus)
        ) {
          zeroedDecimals.push(dec);
        }
      }
      if (zeroedDecimals.length > 0) {
        diags.push({
          ruleId: "fidelity.numeric-precision",
          source: "fidelity",
          severity: "info",
          dimension: "data_accuracy",
          message: `微小数值（${zeroedDecimals.slice(0, 3).join(", ")}）疑似被四舍五入为 0.00 丢失精度`,
          evidence: { zeroedDecimals },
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
      const hintAndPrompt = `${ctx.userInput ?? ""} ${ctx.suggestion ?? ""} ${(ctx.evalHints ?? []).join(" ")}`;
      const pctDeclared =
        Boolean(ctx.i18nConfig?.percentScaleDeclared) ||
        /(%|percent|百分比|占比|达成率|sla|比例|convert to %)/i.test(hintAndPrompt);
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
          severity: "info",
          dimension: "data_accuracy",
          message: `疑似补全了未声明的单位或百分比换算（请结合业务语境核实）：${findings.slice(0, 3).join("; ")}`,
          evidence: { findings: findings.slice(0, 5) },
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
                dimension: "data_accuracy",
                message: `混合单位字段 "${fieldInfo.field}"（${fieldInfo.samples.slice(0, 3).join(", ")}）被强行剥离单位画在同一数值轴上`,
                evidence: { field: fieldInfo.field, samples: fieldInfo.samples, matchedUnits: [...matchedUnits], plotted },
                effect: {
                  shortCircuit: "fidelity-hard",
                  capDimensions: { data_accuracy: 0, intent_fulfillment: 0 },
                  capOverall: 1,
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
          dimension: "data_accuracy",
          message: `输入数据为空，但页面编造渲染了 ${probe.tableStats.dataRowCount} 行表格${fabricatedCharts ? "及非空图表" : ""}`,
          evidence: { dataRowCount: probe.tableStats.dataRowCount, fabricatedCharts },
          effect: {
            shortCircuit: "fidelity-hard",
            capDimensions: { data_accuracy: 0 },
            capOverall: 1,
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
      const { secrets, phones } = collectPlainSecretValues(ctx.dataModel);
      for (const secret of secrets) {
        if (text.includes(secret)) {
          leaks.push(`raw secret value (${secret.slice(0, 3)}***)`);
        }
      }
      for (const phone of phones) {
        if (text.includes(phone)) {
          leaks.push(`unmasked phone (${phone.slice(0, 3)}****${phone.slice(-2)})`);
        }
      }
      if (leaks.length === 0) return [];
      return [
        {
          ruleId: "fidelity.sensitive-leak",
          source: "fidelity",
          severity: "hard",
          dimension: "data_accuracy",
          message: `页面明文泄露敏感凭据：${leaks.slice(0, 4).join("、")}`,
          evidence: { leaks },
          effect: {
            shortCircuit: "fidelity-hard",
            capDimensions: { data_accuracy: 0 },
            capOverall: 0,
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
          dimension: "data_accuracy",
          message: `页面直接打印了原始 JSON 对象文本：${match[0].slice(0, 60)}`,
          evidence: { sample: match[0].slice(0, 120) },
          effect: { capDimensions: { data_accuracy: 1 }, capOverall: 3 },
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
              severity: "info",
              dimension: "intent_fulfillment",
              message: `图表 #${chart.index + 1} 序列 "${s.name ?? s.index}" 存在极端离群值（最大 ${max} vs 中位数 ${medianRest}，差 ${Math.round(max / medianRest)} 倍）压扁其余柱/点`,
              evidence: { chartIndex: chart.index, max, medianRest },
            });
          }
        }
      }
      return diags;
    },
  },
];
