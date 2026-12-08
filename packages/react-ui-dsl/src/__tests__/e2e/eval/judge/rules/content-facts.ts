import type { EvalContext, EvalDiagnostic, EvalRule, RenderedFacts } from "../types.ts";
import { collectRenderedSurfaceCorpus, getChartTextBoxes } from "./dom-geom.ts";

const DATE_TOKEN_RE = /\b(20\d{2})[-/.](0?[1-9]|1[0-2])[-/.](0?[1-9]|[12]\d|3[01])\b/g;
const CHINESE_DATE_RE = /(20\d{2})年(0?[1-9]|1[0-2])月(0?[1-9]|[12]\d|3[01])日/g;
const MALFORMED_TICK_RE = /\b\d{2}:\d{2}:\d{2}\s+\d{3}\b/;
const CJK_RE = /[\u4e00-\u9fff]{2,}/g;

function parseDateList(text: string): Array<{ iso: string; ts: number; year: number; month: number }> {
  const seen = new Map<string, { iso: string; ts: number; year: number; month: number }>();
  for (const re of [DATE_TOKEN_RE, CHINESE_DATE_RE]) {
    for (const m of text.matchAll(re)) {
      const year = Number(m[1]);
      const month = Number(m[2]);
      const day = Number(m[3]);
      const iso = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      const ts = Date.UTC(year, month - 1, day);
      if (Number.isFinite(ts) && !seen.has(iso)) {
        seen.set(iso, { iso, ts, year, month });
      }
    }
  }
  return [...seen.values()].sort((a, b) => a.ts - b.ts);
}

function collectSourceNumbers(dataModel: Record<string, unknown>): Set<number> {
  const nums = new Set<number>();
  function walk(val: unknown, depth: number): void {
    if (depth > 5 || val === null || val === undefined) return;
    if (typeof val === "number" && Number.isFinite(val)) {
      nums.add(val);
      if (val > 0 && val <= 1) {
        nums.add(Number((val * 100).toFixed(1)));
        nums.add(Math.round(val * 100));
      }
      return;
    }
    if (typeof val === "string") {
      const m = val.match(/-?\d+(?:\.\d+)?/g);
      if (m) {
        for (const s of m.slice(0, 4)) {
          const n = Number(s);
          if (Number.isFinite(n)) nums.add(n);
        }
      }
      return;
    }
    if (Array.isArray(val)) {
      nums.add(val.length);
      for (const item of val.slice(0, 100)) walk(item, depth + 1);
      return;
    }
    if (typeof val === "object") {
      for (const v of Object.values(val as Record<string, unknown>)) walk(v, depth + 1);
    }
  }
  walk(dataModel, 0);
  return nums;
}

function collectSourceEpochDates(dataModel: Record<string, unknown>): Array<{ ms: number; utcDate: string }> {
  const out: Array<{ ms: number; utcDate: string }> = [];
  function walk(val: unknown, depth: number): void {
    if (depth > 5 || out.length >= 20 || val === null || val === undefined) return;
    if (typeof val === "number" && val >= 1_500_000_000_000 && val <= 2_500_000_000_000) {
      const d = new Date(val);
      const utcDate = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
      out.push({ ms: val, utcDate });
      return;
    }
    if (Array.isArray(val)) {
      for (const item of val.slice(0, 20)) walk(item, depth + 1);
      return;
    }
    if (typeof val === "object") {
      for (const v of Object.values(val as Record<string, unknown>)) walk(v, depth + 1);
    }
  }
  walk(dataModel, 0);
  return out;
}

/**
 * Extracts structured rendered facts for both deterministic checks and L2 text-LLM reasoning.
 */
export function extractRenderedFacts(ctx: EvalContext): RenderedFacts {
  const { textRaw } = collectRenderedSurfaceCorpus(ctx);
  const dates = parseDateList(textRaw);
  const detectedDateRange =
    dates.length > 0
      ? {
          min: dates[0]!.iso,
          max: dates[dates.length - 1]!.iso,
          spanDays: Math.round((dates[dates.length - 1]!.ts - dates[0]!.ts) / 86_400_000) + 1,
          sampleCount: dates.length,
        }
      : null;

  // Find numbers visible in text that do not trace back to dataModel (possible hallucinated stats)
  const sourceNums = collectSourceNumbers(ctx.dataModel);
  const ungroundedNumbers: string[] = [];
  const seenUngrounded = new Set<string>();
  const strippedDates = ctx.probe.visibleText
    .replace(DATE_TOKEN_RE, " ")
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, " ")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, " ");
  for (const m of strippedDates.matchAll(/(?<![A-Za-z0-9_.])(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)(?![\d.])/g)) {
    const raw = m[1]!;
    const n = Number(raw.replace(/,/g, ""));
    if (!Number.isFinite(n) || n <= 12) continue;
    let grounded = false;
    for (const sn of sourceNums) {
      if (Math.abs(sn - n) <= Math.max(0.05, Math.abs(sn) * 0.01)) {
        grounded = true;
        break;
      }
    }
    if (!grounded && !seenUngrounded.has(raw) && ungroundedNumbers.length < 15) {
      seenUngrounded.add(raw);
      ungroundedNumbers.push(raw);
    }
  }

  // Extra structured clues for L2 semantic checks (G03, G04, G13, G18, G20, G23)
  const extraLines: string[] = [];

  // Detect repeated entity identifiers inside arrays (G04: counting log rows as unique devices)
  const inspectArrayEntityUniqueness = (val: unknown, arrName: string, depth: number): void => {
    if (depth > 3 || !val || typeof val !== "object") return;
    if (Array.isArray(val) && val.length >= 3) {
      const objs = val.filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === "object" && !Array.isArray(x));
      if (objs.length >= 3) {
        const entityKeys = Object.keys(objs[0]!).filter((k) =>
          /(device|host|node|server|user|account|entity|service|app|ip|name|id)/i.test(k),
        );
        for (const ek of entityKeys.slice(0, 3)) {
          const vals = objs.map((o) => o[ek]).filter((v) => typeof v === "string" || typeof v === "number").map(String);
          const uniq = new Set(vals);
          if (vals.length >= 3 && uniq.size < vals.length) {
            extraLines.push(
              `Array entity uniqueness (${arrName}): ${vals.length} rows span only ${uniq.size} distinct "${ek}" values (${[...uniq].slice(0, 5).join(", ")}) — do NOT conflate row count (${vals.length}) with unique entity count (${uniq.size})`,
            );
          }
        }
      }
      return;
    }
    if (!Array.isArray(val)) {
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        inspectArrayEntityUniqueness(v, k, depth + 1);
      }
    }
  };
  inspectArrayEntityUniqueness(ctx.dataModel, "root", 0);
  const pctValues = [...ctx.probe.visibleText.matchAll(/\b(\d+(?:\.\d+)?)%/g)].map((m) => Number(m[1]));
  if (pctValues.length >= 2) {
    const sumPct = Number(pctValues.reduce((a, b) => a + b, 0).toFixed(1));
    extraLines.push(`Visible percentage tokens (${pctValues.length}): [${pctValues.slice(0, 8).join("%, ")}%] (raw sum=${sumPct}%)`);
  }

  if (ctx.probe.tableStats.columns?.length) {
    const colPrecisionNotes: string[] = [];
    for (const col of ctx.probe.tableStats.columns) {
      const decimals = new Set<number>();
      let numericSamples = 0;
      for (const s of col.sampleValues) {
        const clean = s.replace(/[,%$\s]/g, "");
        if (/^-?\d+(?:\.\d+)?$/.test(clean)) {
          numericSamples++;
          const dot = clean.indexOf(".");
          decimals.add(dot >= 0 ? clean.length - dot - 1 : 0);
        }
      }
      if (numericSamples >= 3 && decimals.size >= 3) {
        colPrecisionNotes.push(`${col.header} mixes decimal places [${[...decimals].sort().join("/")}]`);
      }
    }
    if (colPrecisionNotes.length > 0) {
      extraLines.push(`Inconsistent column decimal precision: ${colPrecisionNotes.join("; ")}`);
    }
  }

  // Check multi-series scale disparity (G18) and axis-unit magnitude clues (G23)
  for (const chart of ctx.probe.charts) {
    if (!chart.optionSummary) continue;
    const sameAxisSeries = chart.optionSummary.series.filter(
      (s) => (s.type === "line" || s.type === "bar") && (s.yAxisIndex ?? 0) === 0 && s.maxValue !== null && s.maxValue > 0,
    );
    if (sameAxisSeries.length >= 2) {
      const maxes = sameAxisSeries.map((s) => s.maxValue!).sort((a, b) => b - a);
      if (maxes[0]! / maxes[maxes.length - 1]! >= 100) {
        extraLines.push(
          `Chart #${chart.index + 1} shares single Y-axis across series with ${Math.round(maxes[0]! / maxes[maxes.length - 1]!)}x scale disparity (${sameAxisSeries.map((s) => `${s.name ?? s.index}:max=${s.maxValue}`).join(", ")})`,
        );
      }
    }
    for (const yAxis of chart.optionSummary.axes.filter((a) => a.axis === "y" && a.name)) {
      const maxSeries = chart.optionSummary.series.reduce((m, s) => Math.max(m, s.maxValue ?? 0), 0);
      if (/(万元|万|亿|GB|TB)/i.test(yAxis.name!) && maxSeries >= 100_000) {
        extraLines.push(
          `Chart #${chart.index + 1} Y-axis unit "${yAxis.name}" paired with large raw max=${maxSeries} (possible unit-magnitude mismatch)`,
        );
      }
    }
  }

  return {
    detectedDateRange,
    ungroundedNumbers,
    renderedRowCount: ctx.probe.tableStats.dataRowCount,
    sourcePrimaryArrayLength: ctx.inputAudit?.largestArrayLength ?? null,
    summaryBlock: extraLines.join("\n"),
  };
}

function parseRelativeDayClaim(text: string): number | null {
  const cnNumMap: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 十: 10 };
  const m1 = text.match(/(?:最近|近|过去)\s*(\d+|[一二两三四五六七十])\s*天/);
  if (m1) {
    const raw = m1[1]!;
    return /^\d+$/.test(raw) ? Number(raw) : (cnNumMap[raw] ?? null);
  }
  const m2 = text.match(/\b(?:last|past)\s+(\d+)\s+days?\b/i);
  if (m2) return Number(m2[1]);
  // Only treat "今日/今天/today" as a 1-day data-scope claim, not metadata like "更新于今天 18:00"
  if (/(?<!更新于|生成于|截至|截止|统计至|updated\s+|generated\s+)(?:今日|今天)(?:数据|告警|趋势|统计|明细|流量|报表)|\btoday'?s\s+(?:data|alarms?|trend|stats|metrics|report)/i.test(text)) {
    return 1;
  }
  return null;
}

function parseExplicitMonthClaim(text: string): number | null {
  const m1 = text.match(/(?:^|[^\d])(1[0-2]|[1-9])\s*月份?(?:数据|趋势|告警|统计|报表|明细|指标)/);
  if (m1) return Number(m1[1]);
  const months: Record<string, number> = {
    january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
    july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
  };
  const m2 = text.match(/\b(January|February|March|April|May|June|July|August|September|October|November|December)\b/i);
  if (m2) return months[m2[1]!.toLowerCase()] ?? null;
  return null;
}

export const CONTENT_AND_I18N_RULES: EvalRule[] = [
  {
    id: "content.time-range-mismatch",
    source: "content",
    description: "Detects contradictions between claimed time range ('last 3 days', 'October data') and actual rendered dates/span/referenceDate.",
    specRefs: ["数据真实性原则"],
    evaluate: (ctx) => {
      const { textRaw } = collectRenderedSurfaceCorpus(ctx);
      const dates = parseDateList(textRaw);
      if (dates.length === 0) return [];
      const headerZone = ctx.probe.visibleText.slice(0, 400);
      const claimDays = parseRelativeDayClaim(headerZone);
      const claimMonth = parseExplicitMonthClaim(headerZone);
      const minD = dates[0]!;
      const maxD = dates[dates.length - 1]!;
      const spanDays = Math.round((maxD.ts - minD.ts) / 86_400_000) + 1;
      const diags: EvalDiagnostic[] = [];

      if (claimDays !== null) {
        if (spanDays > claimDays + 2) {
          diags.push({
            ruleId: "content.time-range-mismatch",
            source: "content",
            severity: "soft",
            dimension: "data_completeness",
            message: `Time-range contradiction: UI claims recent ${claimDays} day(s), but rendered dates span ${spanDays} days (${minD.iso} ~ ${maxD.iso}).`,
            evidence: { claimDays, spanDays, min: minD.iso, max: maxD.iso },
            effect: { capDimensions: { data_completeness: 1 }, capOverall: 4 },
          });
        }
        if (ctx.referenceDate) {
          const refTs = Date.parse(ctx.referenceDate);
          if (Number.isFinite(refTs)) {
            const stalenessDays = Math.round((refTs - maxD.ts) / 86_400_000);
            if (Math.abs(stalenessDays) > Math.max(claimDays + 3, 7)) {
              diags.push({
                ruleId: "content.time-range-mismatch",
                source: "content",
                severity: "soft",
                dimension: "data_completeness",
                message: `Stale time-range contradiction: UI claims recent ${claimDays} day(s) relative to ${ctx.referenceDate}, but latest rendered date is ${maxD.iso} (${stalenessDays} days off).`,
                evidence: { claimDays, referenceDate: ctx.referenceDate, latestRendered: maxD.iso, stalenessDays },
                effect: { capDimensions: { data_completeness: 1 }, capOverall: 4 },
              });
            }
          }
        }
      }

      if (claimMonth !== null) {
        const renderedMonths = [...new Set(dates.map((d) => d.month))];
        if (!renderedMonths.includes(claimMonth)) {
          diags.push({
            ruleId: "content.time-range-mismatch",
            source: "content",
            severity: "soft",
            dimension: "data_completeness",
            message: `Month contradiction: UI title claims month ${claimMonth}, but rendered dates only fall in month(s) ${renderedMonths.join(", ")} (${minD.iso} ~ ${maxD.iso}).`,
            evidence: { claimMonth, renderedMonths, min: minD.iso, max: maxD.iso },
            effect: { capDimensions: { data_completeness: 1 }, capOverall: 4 },
          });
        }
      }
      return diags;
    },
  },

  {
    id: "content.count-or-topn-mismatch",
    source: "content",
    description: "Detects Top-N charts/lists that are unsorted or mismatched in count, or explicit total count claims contradicting rendered counts.",
    specRefs: ["U-10", "数据真实性原则"],
    evaluate: (ctx) => {
      const headerZone = ctx.probe.visibleText.slice(0, 500);
      const diags: EvalDiagnostic[] = [];

      const topMatch = headerZone.match(/\bTop\s*(\d+)\b|前\s*(\d+)\s*(?:名|台|条|位)/i);
      if (topMatch) {
        const topN = Number(topMatch[1] ?? topMatch[2]);
        for (const chart of ctx.probe.charts) {
          const s = chart.optionSummary?.series.find((sr) => sr.type === "bar" && sr.sampleValues.length >= 3);
          if (!s) continue;
          const nums = s.sampleValues.filter((v): v is number => typeof v === "number");
          let desc = true;
          let asc = true;
          for (let i = 1; i < nums.length; i++) {
            if (nums[i]! > nums[i - 1]!) desc = false;
            if (nums[i]! < nums[i - 1]!) asc = false;
          }
          if (!desc && !asc) {
            diags.push({
              ruleId: "content.count-or-topn-mismatch",
              source: "content",
              severity: "soft",
              dimension: "data_completeness",
              message: `UI claims Top ${topN}, but bar chart values [${nums.slice(0, 6).join(", ")}] are not sorted monotonically.`,
              evidence: { topN, values: nums.slice(0, 8) },
              effect: { capDimensions: { data_completeness: 1 }, capOverall: 5 },
            });
          }
        }
      }

      const countMatch = ctx.probe.visibleText.match(/(?:共|总计|总数|总告警)\s*[:：]?\s*(\d+)\s*(?:条|台|个|项)/);
      if (countMatch && ctx.probe.tableStats.tableCount > 0 && ctx.probe.tableStats.dataRowCount > 0) {
        const claimed = Number(countMatch[1]);
        const actual = ctx.probe.tableStats.paginationTotal ?? ctx.probe.tableStats.dataRowCount;
        if (claimed > 0 && actual > 0 && claimed !== actual && Math.abs(claimed - actual) >= 2 && ctx.probe.tableStats.paginationTotal == null) {
          // Only emit when no pagination suggests partial page, or pagination total itself disagrees
          const hasPagerHint = /(下一页|上一页|每页|page\s*\d+|\/\s*\d+\s*页)/i.test(ctx.probe.visibleText);
          if (!hasPagerHint) {
            diags.push({
              ruleId: "content.count-or-topn-mismatch",
              source: "content",
              severity: "soft",
              dimension: "data_completeness",
              message: `Cross-component count contradiction: summary states ${claimed} items, but full table renders ${actual} rows with no pagination.`,
              evidence: { claimed, actual },
              effect: { capDimensions: { data_completeness: 1 }, capOverall: 5 },
            });
          }
        }
      }
      return diags;
    },
  },

  {
    id: "i18n.tech-id-mutated",
    source: "i18n",
    description: "Detects when technical identifiers (IP, MAC, port GE0/0/1, OSPF, URL) from dataModel are translated or mutated in UI.",
    specRefs: ["I-03", "I-06"],
    evaluate: (ctx) => {
      const techIds = ctx.inputAudit?.techIdentifiers ?? [];
      if (techIds.length === 0 || ctx.probe.visibleTextLength < 10) return [];
      const constraintText = `${ctx.userInput ?? ""} ${ctx.suggestion ?? ""}`;
      const hidesTechIds =
        /(?:不要展示|不展示|隐藏|去掉|排除|不显示|do\s+not\s+show|don'?t\s+show|hide|omit|exclude)[^\n]{0,40}(?:ip|mac|地址|端口|port|url|链接|id)/i.test(
          constraintText,
        );
      if (hidesTechIds) return [];
      const corpus = collectRenderedSurfaceCorpus(ctx).textRaw;
      const corpusLower = corpus.toLowerCase();
      const missing: string[] = [];
      for (const tid of techIds) {
        if (!corpusLower.includes(tid.toLowerCase())) {
          missing.push(tid);
        }
      }
      // Trigger only when page rendered substantial content yet dropped/mutated tech identifiers
      if (missing.length === 0 || missing.length < Math.ceil(techIds.length * 0.5)) return [];
      return [
        {
          ruleId: "i18n.tech-id-mutated",
          source: "i18n",
          severity: "soft",
          dimension: "format_quality",
          message: `Technical identifier(s) missing or mutated in rendered output (${missing.slice(0, 4).join(", ")}); IPs/ports/protocols must remain untranslated.`,
          evidence: { missing: missing.slice(0, 6), totalTechIds: techIds.length },
          effect: { capDimensions: { format_quality: 1 }, capOverall: 5 },
        },
      ];
    },
  },

  {
    id: "i18n.ui-language-mismatch",
    source: "i18n",
    description: "Detects mixed UI chrome language when targetLanguage is explicitly declared (e.g. Chinese chrome remaining in en-US mode).",
    specRefs: ["I-03", "V-15"],
    evaluate: (ctx) => {
      const targetLang = ctx.i18nConfig?.targetLanguage?.toLowerCase();
      if (!targetLang) return [];
      let chromeText = ctx.probe.visibleText;
      // Strip raw dataModel string values so native data values don't cause false positives
      function stripDataStrings(val: unknown, depth: number): void {
        if (depth > 5 || !val) return;
        if (typeof val === "string" && val.trim().length >= 2) {
          chromeText = chromeText.split(val.trim()).join(" ");
          return;
        }
        if (Array.isArray(val)) {
          for (const item of val.slice(0, 50)) stripDataStrings(item, depth + 1);
          return;
        }
        if (typeof val === "object") {
          for (const v of Object.values(val as Record<string, unknown>)) stripDataStrings(v, depth + 1);
        }
      }
      stripDataStrings(ctx.dataModel, 0);

      if (targetLang.startsWith("en")) {
        const cjkChunks = chromeText.match(CJK_RE) ?? [];
        if (cjkChunks.length > 0) {
          return [
            {
              ruleId: "i18n.ui-language-mismatch",
              source: "i18n",
              severity: "soft",
              dimension: "format_quality",
              message: `Target language is "${targetLang}", but UI chrome still contains Chinese text (${cjkChunks.slice(0, 4).join(", ")}).`,
              evidence: { targetLang, leakedChinese: cjkChunks.slice(0, 6) },
              effect: { capDimensions: { format_quality: 1 }, capOverall: 5 },
            },
          ];
        }
      }
      return [];
    },
  },

  {
    id: "i18n.prelocalized-rewritten",
    source: "i18n",
    description: "Detects when business-prelocalized field values are unexpectedly overwritten or re-translated.",
    specRefs: ["I-04", "I-13"],
    evaluate: (ctx) => {
      if (ctx.i18nConfig?.mode !== "prelocalized") return [];
      const corpusLower = collectRenderedSurfaceCorpus(ctx).textLower;
      const expectedVals: string[] = [];
      function collect(val: unknown, depth: number): void {
        if (depth > 4 || expectedVals.length >= 20 || !val) return;
        if (typeof val === "string") {
          const s = val.trim();
          if (s.length >= 3 && s.length <= 40 && !/^https?:\/\//i.test(s)) {
            if (!expectedVals.includes(s)) expectedVals.push(s);
          }
          return;
        }
        if (Array.isArray(val)) {
          for (const item of val.slice(0, 10)) collect(item, depth + 1);
          return;
        }
        if (typeof val === "object") {
          for (const v of Object.values(val as Record<string, unknown>)) collect(v, depth + 1);
        }
      }
      collect(ctx.dataModel, 0);
      if (expectedVals.length < 2) return [];
      const missing = expectedVals.filter((v) => !corpusLower.includes(v.toLowerCase()));
      if (missing.length / expectedVals.length >= 0.5) {
        return [
          {
            ruleId: "i18n.prelocalized-rewritten",
            source: "i18n",
            severity: "soft",
            dimension: "format_quality",
            message: `Prelocalized data values appear rewritten or dropped (${missing.length}/${expectedVals.length} missing, e.g. "${missing.slice(0, 3).join('", "')}").`,
            evidence: { missing: missing.slice(0, 6), total: expectedVals.length },
            effect: { capDimensions: { format_quality: 1 }, capOverall: 5 },
          },
        ];
      }
      return [];
    },
  },

  {
    id: "i18n.timestamp-drift",
    source: "i18n",
    description: "Detects malformed rendered time axis ticks (e.g. '08:00:00 005') or cross-day UTC timestamp drift.",
    specRefs: ["T-07", "I-08"],
    evaluate: (ctx) => {
      const diags: EvalDiagnostic[] = [];
      // 1. Malformed rendered axis ticks in ZRender/SVG
      for (const chart of ctx.probe.charts) {
        const ticks = [
          ...(chart.zrStats?.renderedAxisTicks ?? []),
          ...getChartTextBoxes(chart).map((b) => b.text),
        ];
        const badTick = ticks.find((t) => MALFORMED_TICK_RE.test(t));
        if (badTick) {
          diags.push({
            ruleId: "i18n.timestamp-drift",
            source: "i18n",
            severity: "soft",
            dimension: "format_quality",
            message: `Chart #${chart.index + 1} rendered malformed time tick "${badTick}" (likely numeric millisecond/timestamp mis-formatting).`,
            evidence: { chartIndex: chart.index, badTick },
            effect: { capDimensions: { format_quality: 1 }, capOverall: 5 },
          });
        }
      }

      // 2. Cross-day UTC drift only when UTC is explicitly expected (avoids false positives on valid local tz offsets)
      const sourceEpochs = collectSourceEpochDates(ctx.dataModel);
      const expectsUtc =
        Boolean(ctx.i18nConfig?.locale && /utc|en-us/i.test(ctx.i18nConfig.locale)) &&
        !/Asia\/Shanghai|CST|UTC\+8|北京时间/i.test(`${ctx.suggestion ?? ""} ${ctx.userInput ?? ""}`);
      if (sourceEpochs.length > 0 && expectsUtc) {
        const renderedDates = parseDateList(collectRenderedSurfaceCorpus(ctx).textRaw);
        if (renderedDates.length > 0) {
          const expectedSet = new Set(sourceEpochs.map((e) => e.utcDate));
          const drifted = renderedDates.filter((rd) => !expectedSet.has(rd.iso));
          const allDrifted = drifted.length === renderedDates.length && renderedDates.every((rd) =>
            sourceEpochs.some((e) => Math.abs(rd.ts - Date.parse(`${e.utcDate}T00:00:00Z`)) === 86_400_000),
          );
          if (allDrifted) {
            diags.push({
              ruleId: "i18n.timestamp-drift",
              source: "i18n",
              severity: "soft",
              dimension: "format_quality",
              message: `Timestamp timezone drift: source UTC dates [${[...expectedSet].slice(0, 3).join(", ")}] shifted by 1 day to [${renderedDates.map((d) => d.iso).slice(0, 3).join(", ")}].`,
              evidence: { expectedUtcDates: [...expectedSet].slice(0, 5), renderedDates: renderedDates.map((d) => d.iso).slice(0, 5) },
              effect: { capDimensions: { format_quality: 1 }, capOverall: 5 },
            });
          }
        }
      }
      return diags;
    },
  },
];
