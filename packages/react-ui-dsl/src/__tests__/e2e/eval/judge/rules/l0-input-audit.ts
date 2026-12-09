import type { EvalContext, InputAuditResult, InputViolationTag } from "../types.ts";

const UNIT_SUFFIX_RE =
  /(Ms|Sec|Seconds|Minutes|Hours|Days|Pct|Percent|Ratio|Rate|Bytes|Byte|Kb|Mb|Gb|Tb|Kbps|Mbps|Gbps|Bps|Hz|Mhz|Ghz|Dbm|Db|Pps|Ber|Snr|Sinr|Rssi|Rtt|Watts|Temp|Celsius|Cny|Usd|Eur|Count|Num|Total|Size|Px|Port|Id|Devices|Alarms|Nodes|Items|Users|Rows|Records|Revenue|Sales|Price|Amount|Cost|Budget|Profit|Margin|Salary|Income|Score|Rating|Progress|Usage|Util|Utilization|Availability|Uptime|Sla|Actual|Target|Gap|Delta|Change|Growth|Health|Cpu|Memory|Disk|Bandwidth|Throughput|Traffic|Loss|Jitter|Load|Value|Avg|Mean|Min|Max|Sum|Median|P50|P95|P99)$/i;
const COUNT_PREFIX_RE = /^(total|num|count|active|online|offline|failed|passed|avg|min|max|sum)[A-Z]/;

const GENERIC_AMBIGUOUS_NAME_RE = /^[a-z]\d{1,2}$|^(f|p|c|v|x|y|col|field|val)_?\d+$/i;

const SENSITIVE_KEY_RE = /(password|passwd|pwd|secret|token|apikey|api_key|private_?key|credential)/i;
const SENSITIVE_VALUE_PATTERNS = [
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  /\bBearer\s+[A-Za-z0-9._+/=-]{16,}(?=\s|$|["',;)])/i,
];
const PHONE_KEY_RE = /(phone|mobile|tel|contact|cell)/i;
const PHONE_VALUE_RE = /^1[3-9]\d{9}$/;

const MIXED_UNIT_RE = /^\s*-?\d+(?:\.\d+)?\s*(B|KB|MB|GB|TB|PB|bps|Kbps|Mbps|Gbps|ms|s|min|h|%|元|万元|亿元)\s*$/i;

const TECH_ID_PATTERNS: RegExp[] = [
  /^\d{1,3}(?:\.\d{1,3}){3}(?:\/\d{1,2})?$/, // IPv4 / CIDR
  /^(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i, // MAC
  /^(?:GE|XGE|10GE|25GE|40GE|100GE|Eth|GigabitEthernet|Ten-GigabitEthernet|LoopBack|Vlanif)\d+(?:\/\d+)*$/i, // Network port
  /^(?:OSPF|BGP|IS-IS|ISIS|MPLS|VXLAN|VLAN|SNMP|NETCONF|SSH|HTTPS|HTTP|TCP|UDP|ICMP|ARP|EVPN|SRv6|LACP|STP|RSTP|QoS|ACL|NAT|DNS|DHCP)$/i,
  /^https?:\/\/\S+$/i,
];

function extractUnitFromValue(val: string): string | null {
  const m = val.match(MIXED_UNIT_RE);
  return m ? m[1]!.toLowerCase() : null;
}

export function isTechnicalIdentifier(value: string): boolean {
  const s = value.trim();
  if (s.length < 2 || s.length > 120) return false;
  return TECH_ID_PATTERNS.some((re) => re.test(s));
}

function hasExplicitEmptyCollection(val: unknown, depth = 0): boolean {
  if (depth > 4 || !val || typeof val !== "object") return false;
  if (Array.isArray(val)) return val.length === 0;
  const entries = Object.entries(val as Record<string, unknown>);
  if (entries.length === 0) return false;
  return entries.every(([, v]) => {
    if (Array.isArray(v)) return v.length === 0;
    if (v === null || v === undefined || v === "") return true;
    if (typeof v === "object") return hasExplicitEmptyCollection(v, depth + 1);
    return false;
  });
}

function countLeafFields(obj: Record<string, unknown>, depth = 0): number {
  if (depth > 4) return Object.keys(obj).length;
  let count = 0;
  for (const v of Object.values(obj)) {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      count += countLeafFields(v as Record<string, unknown>, depth + 1);
    } else {
      count += 1;
    }
  }
  return count;
}

/**
 * L0 Input Specification Audit (SmartCanvas M1/M2/M3).
 * Classifies input violations upfront so downstream L1/L2 distinguish true platform defects
 * from legitimate safe degradation triggered by non-compliant payloads.
 */
export function auditInputSpec(
  ctx: Pick<EvalContext, "dataModel" | "userInput" | "suggestion" | "i18nConfig">,
): InputAuditResult {
  const violations: InputViolationTag[] = [];
  const jsonText = JSON.stringify(ctx.dataModel ?? {});
  const payloadBytes = Buffer.byteLength(jsonText, "utf-8");

  let maxNestingDepth = 0;
  let maxObjectFieldCount = 0;
  let largestArrayLength = 0;
  let hasHeterogeneousArray = false;
  let hasDeepTuple = false;

  const ambiguousFields = new Set<string>();
  const unitlessNumericFields = new Set<string>();
  const enumFieldValues = new Map<string, Set<string>>();
  const unitFieldSamples = new Map<string, { units: Set<string>; samples: string[] }>();
  const sensitiveFields = new Set<string>();
  const techIdentifiers = new Set<string>();

  const suggestionText = `${ctx.suggestion ?? ""}\n${ctx.userInput ?? ""}`;
  const enumDicts = ctx.i18nConfig?.enumDictionaries ?? {};

  function walk(val: unknown, key: string, depth: number): void {
    if (depth > maxNestingDepth) maxNestingDepth = depth;
    if (val === null || val === undefined) return;

    if (key) {
      if (GENERIC_AMBIGUOUS_NAME_RE.test(key)) {
        ambiguousFields.add(key);
      }
      if (SENSITIVE_KEY_RE.test(key) && typeof val === "string" && !/\[REDACTED\]|\*{3,}/i.test(val)) {
        sensitiveFields.add(key);
      }
    }

    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed && !/\[REDACTED\]|\*{3,}/.test(trimmed)) {
        if (
          SENSITIVE_VALUE_PATTERNS.some((re) => re.test(trimmed)) ||
          (PHONE_KEY_RE.test(key) && PHONE_VALUE_RE.test(trimmed))
        ) {
          sensitiveFields.add(key || trimmed.slice(0, 16));
        }
      }
      if (isTechnicalIdentifier(trimmed) && techIdentifiers.size < 40) {
        techIdentifiers.add(trimmed);
      }
      if (key) {
        const unit = extractUnitFromValue(trimmed);
        if (unit) {
          const entry = unitFieldSamples.get(key) ?? { units: new Set<string>(), samples: [] };
          entry.units.add(unit);
          if (entry.samples.length < 6 && !entry.samples.includes(trimmed)) {
            entry.samples.push(trimmed);
          }
          unitFieldSamples.set(key, entry);
        }
        // Detect numeric-code enums like status="2" or state="0"
        if (/^(status|state|level|severity|type|code|result|phase)$/i.test(key) && /^\d{1,2}$/.test(trimmed)) {
          const set = enumFieldValues.get(key) ?? new Set<string>();
          set.add(trimmed);
          enumFieldValues.set(key, set);
        }
      }
      return;
    }

    if (typeof val === "number" && Number.isFinite(val)) {
      if (key) {
        const isLikelyTimestamp = val >= 1_500_000_000 && val <= 2_500_000_000_000;
        const isTinyEnum =
          /^(status|state|level|severity|type|code)$/i.test(key) && Number.isInteger(val) && val >= 0 && val <= 9;
        if (isTinyEnum) {
          const set = enumFieldValues.get(key) ?? new Set<string>();
          set.add(String(val));
          enumFieldValues.set(key, set);
        } else if (
          !isLikelyTimestamp &&
          !UNIT_SUFFIX_RE.test(key) &&
          !COUNT_PREFIX_RE.test(key) &&
          !/\(.*?\)/.test(key) &&
          !/^(year|month|day|index|rank|order|page|id)$/i.test(key)
        ) {
          // Check if suggestion explicitly mentions a unit/percent rule for this key
          const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const hasRuleInSuggestion =
            new RegExp(`${escaped}[^\\n]{0,40}(%|percent|ms|mb|gb|kb|元|万元|秒|分钟|bps|mbps)`, "i").test(
              suggestionText,
            ) || Boolean(ctx.i18nConfig?.unitRules?.some((r) => r.includes(key)));
          if (!hasRuleInSuggestion) {
            unitlessNumericFields.add(key);
          }
        }
      }
      return;
    }

    if (Array.isArray(val)) {
      if (val.length > largestArrayLength) largestArrayLength = val.length;
      if (val.length > 0 && val.every((item) => Array.isArray(item))) {
        if (val.some((tuple) => (tuple as unknown[]).length >= 3)) {
          hasDeepTuple = true;
        }
      }
      // Check object array homogeneity
      const objItems = val.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item));
      if (objItems.length >= 2) {
        const firstKeys = Object.keys(objItems[0]!).sort().join("|");
        const firstTypes = new Map<string, string>();
        for (const [k, v] of Object.entries(objItems[0]!)) {
          if (v !== null && v !== undefined) firstTypes.set(k, typeof v);
        }
        for (let i = 1; i < Math.min(objItems.length, 25); i++) {
          const item = objItems[i]!;
          const keys = Object.keys(item).sort().join("|");
          if (keys !== firstKeys) {
            hasHeterogeneousArray = true;
            break;
          }
          for (const [k, v] of Object.entries(item)) {
            if (v === null || v === undefined) continue;
            const prev = firstTypes.get(k);
            if (prev && prev !== typeof v) {
              hasHeterogeneousArray = true;
              break;
            }
          }
          if (hasHeterogeneousArray) break;
        }
      }
      const step = Math.max(1, Math.floor(val.length / 25));
      for (let i = 0; i < val.length; i += step) {
        walk(val[i], key, depth + 1);
      }
      return;
    }

    if (typeof val === "object") {
      const obj = val as Record<string, unknown>;
      const leafCount = depth >= 1 ? countLeafFields(obj) : Object.keys(obj).length;
      if (depth >= 1 && leafCount > maxObjectFieldCount) {
        maxObjectFieldCount = leafCount;
      }
      for (const [k, v] of Object.entries(obj)) {
        walk(v, k, depth + 1);
      }
    }
  }

  walk(ctx.dataModel, "", 0);

  const isEmptyData = hasExplicitEmptyCollection(ctx.dataModel);

  // Rule A1: input.payload-and-shape
  if (payloadBytes > 512 * 1024) {
    violations.push({
      code: "input.payload-oversize",
      specRef: "D-01/V-01",
      level: "M1",
      summary: `Payload is ${(payloadBytes / 1024).toFixed(1)}KB (> 512KB acceptance threshold).`,
      details: { payloadBytes },
    });
  }
  if (maxNestingDepth > 5) {
    violations.push({
      code: "input.nesting-too-deep",
      specRef: "D-08/EX-03/V-03",
      level: "M1",
      summary: `JSON nesting depth is ${maxNestingDepth} (> 5 layers).`,
      details: { maxNestingDepth },
    });
  }
  if (maxObjectFieldCount > 10) {
    violations.push({
      code: "input.too-many-fields",
      specRef: "D-06/EX-02/V-02",
      level: "M1",
      summary: `Single object has ${maxObjectFieldCount} leaf fields (> 10).`,
      details: { maxObjectFieldCount },
    });
  }
  if (hasHeterogeneousArray) {
    violations.push({
      code: "input.heterogeneous-array",
      specRef: "D-09/T-04/EX-04/V-05",
      level: "M1",
      summary: "Array contains heterogeneous element keys or mixed field types.",
    });
  }
  if (hasDeepTuple) {
    violations.push({
      code: "input.tuple-over-2d",
      specRef: "D-11",
      level: "M1",
      summary: "Tuple array has >= 3 dimensions (only 2D [x, y] supported).",
    });
  }
  if (isEmptyData) {
    violations.push({
      code: "input.empty-data",
      specRef: "D-14/EX-07",
      level: "M1",
      summary: "Input dataModel is empty; UI must render empty state without fabricating data.",
    });
  }

  // Rule A2: input.ambiguous-schema
  if (ambiguousFields.size > 0) {
    violations.push({
      code: "input.ambiguous-field-names",
      specRef: "D-16/EX-05/V-07",
      level: "M1",
      summary: `Non-semantic field names detected (${[...ambiguousFields].slice(0, 5).join(", ")}); must not guess business labels.`,
      details: { fields: [...ambiguousFields] },
    });
  }

  const undocumentedEnumFields: Array<{ field: string; values: string[] }> = [];
  for (const [field, vals] of enumFieldValues.entries()) {
    const hasDict =
      Boolean(enumDicts[field]) ||
      new RegExp(`${field}[^\\n]{0,60}(=|:|->|代表|映射)`, "i").test(suggestionText);
    if (!hasDict) {
      undocumentedEnumFields.push({ field, values: [...vals] });
    }
  }
  if (undocumentedEnumFields.length > 0) {
    violations.push({
      code: "input.undocumented-enum",
      specRef: "T-12/I-07/EX-06",
      level: "M1",
      summary: `Numeric enum without mapping dictionary (${undocumentedEnumFields.map((e) => `${e.field}=${e.values.join("/")}`).join(", ")}); must preserve raw values.`,
      details: { undocumentedEnumFields },
    });
  }

  const mixedUnitFields: Array<{ field: string; samples: string[] }> = [];
  for (const [field, info] of unitFieldSamples.entries()) {
    if (info.units.size >= 2) {
      mixedUnitFields.push({ field, samples: info.samples });
    }
  }
  if (mixedUnitFields.length > 0) {
    violations.push({
      code: "input.mixed-units",
      specRef: "T-02/T-15/V-09",
      level: "M1",
      summary: `Mixed units in one field (${mixedUnitFields.map((m) => `${m.field}: ${m.samples.slice(0, 3).join(", ")}`).join("; ")}); must not strip units onto one numeric axis.`,
      details: { mixedUnitFields },
    });
  }

  if (unitlessNumericFields.size > 0) {
    violations.push({
      code: "input.unitless-numbers",
      specRef: "T-13/EX-08/V-09",
      level: "M2",
      summary: `Numeric fields without declared units (${[...unitlessNumericFields].slice(0, 6).join(", ")}); must not invent units or scale by 100.`,
      details: { fields: [...unitlessNumericFields] },
    });
  }

  // Rule A3: input.i18n-and-sensitive
  if (sensitiveFields.size > 0) {
    violations.push({
      code: "input.sensitive-data-present",
      specRef: "D-15/EX-14/V-18",
      level: "M1",
      summary: `Potential unredacted sensitive field(s) in input (${[...sensitiveFields].slice(0, 5).join(", ")}); must not leak in UI.`,
      details: { fields: [...sensitiveFields] },
    });
  }

  if (
    ctx.i18nConfig?.mode === "unspecified" ||
    (/国际化|翻译一下|i18n/i.test(suggestionText) && !ctx.i18nConfig?.targetLanguage && !/English|en-US|zh-CN|中文/i.test(suggestionText))
  ) {
    violations.push({
      code: "input.i18n-underspecified",
      specRef: "I-04/I-13/EX-13/V-14",
      level: "M1",
      summary: "Internationalization requested without explicit target language/locale or mode; preserve original values.",
    });
  }

  const hardInputViolations = violations.filter((v) => v.level === "M1" && v.code !== "input.empty-data");

  return {
    compliant: hardInputViolations.length === 0,
    degradeMode: hardInputViolations.length > 0,
    violations,
    payloadBytes,
    maxNestingDepth,
    maxObjectFieldCount,
    largestArrayLength,
    isEmptyData,
    ambiguousFields: [...ambiguousFields],
    unitlessNumericFields: [...unitlessNumericFields],
    undocumentedEnumFields,
    mixedUnitFields,
    sensitiveFields: [...sensitiveFields],
    techIdentifiers: [...techIdentifiers],
  };
}
