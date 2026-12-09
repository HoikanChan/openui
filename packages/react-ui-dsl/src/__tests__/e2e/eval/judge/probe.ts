import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import type { Browser, Page } from "playwright";
import type { ProbeSnapshot } from "./types.ts";

export interface CaptureAndProbeOptions {
  reportUrl: string;
  fixtureIds: string[];
  screenshotsDir?: string;
  /**
   * "always" = capture PNG for every fixture;
   * "none" = skip PNG encoding entirely (fastest when only probing / running deterministic or text-LLM).
   */
  captureScreenshots?: "always" | "none";
  /** CSS selector builder for a fixture container. Defaults to report-app's `[data-fixture-id="..."] .preview-shell`. */
  containerSelector?: (fixtureId: string) => string;
  /** Fallback settle delay (ms) after networkidle + chart readiness. Default 120ms when animation disabled, 350ms otherwise. */
  waitMs?: number;
  /** Disable ECharts animation in eval harness via init script flag. Default true. */
  disableAnimation?: boolean;
  /** Optional renderer override for BaseChart in eval harness ("canvas" | "svg"). */
  chartRenderer?: "canvas" | "svg";
  viewport?: { width: number; height: number };
}

export interface FixtureCaptureAndProbeResult {
  fixtureId: string;
  screenshotPath: string | null;
  probe: ProbeSnapshot | null;
  error?: string;
}

async function importPlaywright(): Promise<typeof import("playwright")> {
  try {
    return await import("playwright");
  } catch {
    throw new Error(
      "Playwright is not installed. Run: pnpm --filter @cloudsop/openui-react-ui-dsl add -D playwright && pnpm exec playwright install chromium",
    );
  }
}

/**
 * Browser-side probe script stored as plain JS source string so transpilers (tsx/esbuild keepNames,
 * swc, babel) can never inject helper calls like `__name(...)` that break inside Playwright's
 * `page.evaluate` browser context.
 */
const BROWSER_PROBE_FN = new Function(
  "arg",
  `
  const sel = arg.sel;
  const id = arg.id;
  const root = document.querySelector(sel);
  if (!root) return null;

  const rootRect = root.getBoundingClientRect();
  const errNode = root.querySelector(".preview-error");
  const hasRenderError = Boolean(errNode);
  const renderErrorText = errNode ? (errNode.textContent || "").trim() : undefined;

  const visibleText = (root.innerText || root.textContent || "")
    .replace(/\\r\\n/g, "\\n")
    .trim()
    .slice(0, 20000);

  const tables = Array.from(root.querySelectorAll("table"));
  const emptyNodes = Array.from(
    root.querySelectorAll(".ant-empty, .ant-empty-description, [data-empty='true']")
  );
  const emptyStateTexts = emptyNodes
    .map(function (n) { return (n.textContent || "").trim(); })
    .filter(Boolean);

  let dataRowCount = 0;
  const tableInstances = [];
  const tableColumns = [];
  const squishedTableColumns = [];
  function measureTextLines(cell) {
    try {
      const txt = (cell.textContent || "").trim();
      if (txt.length <= 2) return 1;
      const range = document.createRange();
      range.selectNodeContents(cell);
      const rects = Array.from(range.getClientRects()).filter(function (r) { return r.width > 1 && r.height > 1; });
      if (rects.length === 0) return 1;
      const ys = [];
      for (let i = 0; i < rects.length; i++) {
        const top = rects[i].top;
        if (!ys.some(function (y) { return Math.abs(y - top) <= 6; })) ys.push(top);
      }
      return Math.max(1, ys.length);
    } catch (_e) {
      return 1;
    }
  }
  const consumedBodyTables = new Set();
  for (let ti = 0; ti < tables.length; ti++) {
    const tbl = tables[ti];
    if (consumedBodyTables.has(tbl)) continue;
    const thEls = Array.from(tbl.querySelectorAll("thead th"));
    let bodyTable = tbl;
    if (thEls.length > 0 && tbl.querySelectorAll("tbody tr").length === 0) {
      // Handle AntD scrollable split tables (separate thead and tbody tables inside .ant-table)
      const wrapper = tbl.closest(".ant-table, .ant-table-container, [class*='table']");
      if (wrapper) {
        const siblingBody = Array.from(wrapper.querySelectorAll("table")).find(function (t) {
          return t !== tbl && t.querySelectorAll("tbody tr").length > 0;
        });
        if (siblingBody) {
          bodyTable = siblingBody;
          consumedBodyTables.add(siblingBody);
        }
      }
    }
    const rows = Array.from(bodyTable.querySelectorAll("tbody tr")).filter(function (tr) {
      const cls = tr.className || "";
      if (cls.indexOf("ant-table-placeholder") >= 0 || cls.indexOf("ant-table-measure-row") >= 0) {
        return false;
      }
      const txt = (tr.textContent || "").trim();
      return txt.length > 0 && !/^(no data|暂无数据|empty)$/i.test(txt);
    });
    dataRowCount += rows.length;
    const tblEmptyNode = bodyTable.querySelector(".ant-empty, .ant-table-placeholder, [data-empty='true']");
    const tblEmptyText = tblEmptyNode ? (tblEmptyNode.textContent || "").trim() : "";
    const tblHasEmpty = rows.length === 0 && (Boolean(tblEmptyNode) || /no data|暂无数据|empty/i.test((bodyTable.textContent || "").trim()));
    tableInstances.push({
      index: tableInstances.length,
      dataRowCount: rows.length,
      hasEmptyState: tblHasEmpty,
      emptyStateText: tblEmptyText || undefined,
      headers: thEls.map(function (h) { return (h.textContent || "").trim(); }).filter(Boolean)
    });
    for (let ci = 0; ci < thEls.length && tableColumns.length < 30; ci++) {
      const th = thEls[ci];
      const header = (th.textContent || "").trim();
      const thRect = th.getBoundingClientRect();
      let nonEmptyCount = 0;
      let placeholderCount = 0;
      let blankCount = 0;
      let totalCells = 0;
      let lineSum = 0;
      let maxCellLen = 0;
      const aligns = [];
      const sampleValues = [];
      for (let ri = 0; ri < rows.length; ri++) {
        const td = rows[ri].children[ci];
        if (!td) continue;
        totalCells++;
        const cellText = (td.textContent || "").trim();
        if (cellText.length > maxCellLen) maxCellLen = cellText.length;
        if (!cellText) {
          blankCount++;
        } else if (cellText === "-" || cellText === "--" || cellText === "—" || cellText === "–" || /^N\\/A$/i.test(cellText)) {
          placeholderCount++;
        } else {
          nonEmptyCount++;
        }
        if (sampleValues.length < 8 && cellText) sampleValues.push(cellText.slice(0, 60));
        const st = window.getComputedStyle(td);
        const align = st.textAlign || "start";
        if (aligns.indexOf(align) < 0) aligns.push(align);
        lineSum += measureTextLines(td);
      }
      tableColumns.push({
        header: header,
        nonEmptyCount: nonEmptyCount,
        placeholderCount: placeholderCount,
        blankCount: blankCount,
        totalCells: totalCells,
        widthPx: Number(thRect.width.toFixed(1)),
        textAligns: aligns,
        sampleValues: sampleValues
      });
      const avgLines = totalCells > 0 ? lineSum / totalCells : 1;
      if (header && thRect.width > 0 && thRect.width < 56 && avgLines >= 2.5 && maxCellLen >= 3) {
        squishedTableColumns.push({
          header: header,
          widthPx: Number(thRect.width.toFixed(1)),
          avgLineCount: Number(avgLines.toFixed(1))
        });
      }
    }
  }

  let paginationTotal = null;
  const pagNode = root.querySelector(".ant-pagination-total-text, [class*='pagination']");
  if (pagNode) {
    const pt = (pagNode.textContent || "").trim();
    const pm = pt.match(/(?:共|total|of)\\s*(\\d+)/i);
    if (pm) paginationTotal = Number(pm[1]);
  }

  // Extract rendered badges/tags with semantic tone for L2 color-meaning verification (G10/G08)
  function classifyColorTone(colorStr, bgStr) {
    const raw = (bgStr && bgStr !== "rgba(0, 0, 0, 0)" && bgStr !== "transparent" ? bgStr : colorStr) || "";
    const m = raw.match(/rgba?\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)/);
    if (!m) return "unknown";
    const r = Number(m[1]), g = Number(m[2]), b = Number(m[3]);
    if (g > r + 25 && g > b + 15) return "green";
    if (r > g + 35 && r > b + 25) return "red";
    if (r > 180 && g > 120 && b < 110) return "amber";
    if (b > r + 30 && b > g + 10) return "blue";
    if (Math.abs(r - g) < 20 && Math.abs(g - b) < 20) return "neutral";
    return "unknown";
  }

  const badges = [];
  const badgeNodes = Array.from(root.querySelectorAll(".ant-tag, .ant-badge-status-text, [class*='badge'], [class*='tag'], [class*='status']")).slice(0, 40);
  for (let bi = 0; bi < badgeNodes.length; bi++) {
    const bn = badgeNodes[bi];
    const bt = (bn.textContent || "").trim();
    if (!bt || bt.length > 40) continue;
    const bs = window.getComputedStyle(bn);
    badges.push({
      text: bt,
      color: bs.color || "",
      backgroundColor: bs.backgroundColor || "",
      semanticTone: classifyColorTone(bs.color, bs.backgroundColor)
    });
  }

  // Ellipsis truncation without title/tooltip (G26) & low contrast sampling
  const truncatedTexts = [];
  const lowContrastSamples = [];
  function parseRgb(str) {
    const m = (str || "").match(/rgba?\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)(?:\\s*,\\s*([\\d.]+))?/);
    if (!m) return null;
    return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
  }
  function relLum(rgb) {
    const c = [rgb.r, rgb.g, rgb.b].map(function (v) {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  }
  function resolveEffectiveBg(node) {
    let cur = node;
    let steps = 0;
    const layers = [];
    while (cur && cur instanceof HTMLElement && steps < 12) {
      const bg = parseRgb(window.getComputedStyle(cur).backgroundColor);
      if (bg && bg.a > 0.01) {
        layers.push(bg);
        if (bg.a >= 0.98) break;
      }
      cur = cur.parentElement;
      steps++;
    }
    let acc = { r: 255, g: 255, b: 255, a: 1 };
    for (let i = layers.length - 1; i >= 0; i--) {
      const top = layers[i];
      const a = Math.max(0, Math.min(1, top.a));
      acc = {
        r: Math.round(top.r * a + acc.r * (1 - a)),
        g: Math.round(top.g * a + acc.g * (1 - a)),
        b: Math.round(top.b * a + acc.b * (1 - a)),
        a: 1
      };
    }
    return { rgb: acc, raw: "rgb(" + acc.r + ", " + acc.g + ", " + acc.b + ")" };
  }
  function resolveEffectiveOpacity(node) {
    let cur = node;
    let op = 1;
    let steps = 0;
    while (cur && cur instanceof HTMLElement && steps < 12) {
      const v = parseFloat(window.getComputedStyle(cur).opacity);
      if (Number.isFinite(v)) op *= v;
      cur = cur.parentElement;
      steps++;
    }
    return op;
  }
  const domTextNodes = [];
  const fontSizes = [];
  let boldTextBlocks = 0;
  const probeTextEls = Array.from(root.querySelectorAll("span, p, td, th, div, h1, h2, h3, h4, a")).slice(0, 260);
  for (let pi = 0; pi < probeTextEls.length; pi++) {
    const el = probeTextEls[pi];
    if (!(el instanceof HTMLElement)) continue;
    const txt = (el.innerText || "").trim();
    if (!txt || txt.length < 2) continue;
    const st = window.getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden") continue;
    if (st.textOverflow === "ellipsis" && el.scrollWidth > el.clientWidth + 16 && truncatedTexts.length < 15) {
      const hasTitle = Boolean(el.getAttribute("title") || el.getAttribute("aria-label") || el.closest("[title]"));
      truncatedTexts.push({
        text: txt.slice(0, 80),
        hasTitleAttr: hasTitle,
        widthPx: el.clientWidth,
        scrollWidthPx: el.scrollWidth
      });
    }
    if (el.children.length === 0) {
      const r = el.getBoundingClientRect();
      if (r.width >= 8 && r.height >= 8) {
        const fs = parseFloat(st.fontSize) || 14;
        fontSizes.push(fs);
        const fw = parseInt(st.fontWeight, 10) || 400;
        if (fw >= 600) boldTextBlocks++;
        if (domTextNodes.length < 120 && !el.closest("svg") && !el.closest("table")) {
          domTextNodes.push({
            text: txt.slice(0, 80),
            x: Number((r.left - rootRect.left).toFixed(1)),
            y: Number((r.top - rootRect.top).toFixed(1)),
            width: Number(r.width.toFixed(1)),
            height: Number(r.height.toFixed(1)),
            role: /^H[1-4]$/.test(el.tagName) ? "title" : "dom"
          });
        }
      }
      if (lowContrastSamples.length < 10) {
        const fsPx = parseFloat(st.fontSize) || 14;
        const clsStr = String(el.className || "");
        const isMutedOrAuxiliary =
          fsPx < 12 ||
          /placeholder|secondary|disabled|sorter|icon|caption|hint|muted/i.test(clsStr) ||
          Boolean(el.closest("[disabled], .ant-typography-secondary, .ant-table-column-sorter, .ant-empty"));
        if (!isMutedOrAuxiliary) {
          const fg = parseRgb(st.color);
          const effBg = resolveEffectiveBg(el);
          const effOpacity = resolveEffectiveOpacity(el);
          if (fg) {
            const alpha = Math.max(0, Math.min(1, fg.a * effOpacity));
            const blended = {
              r: Math.round(fg.r * alpha + effBg.rgb.r * (1 - alpha)),
              g: Math.round(fg.g * alpha + effBg.rgb.g * (1 - alpha)),
              b: Math.round(fg.b * alpha + effBg.rgb.b * (1 - alpha)),
              a: 1
            };
            const l1 = Math.max(relLum(blended), relLum(effBg.rgb));
            const l2 = Math.min(relLum(blended), relLum(effBg.rgb));
            const ratio = Number(((l1 + 0.05) / (l2 + 0.05)).toFixed(2));
            if (ratio < 2.5) {
              lowContrastSamples.push({
                text: txt.slice(0, 40),
                contrastRatio: ratio,
                color: effOpacity < 0.99 ? st.color + " (opacity=" + effOpacity.toFixed(2) + ")" : st.color,
                backgroundColor: effBg.raw
              });
            }
          }
        }
      }
    }
  }

  // Layout anomalies (G25, G28, G30, card proliferation, value-unit line break, boundary)
  let emptyCardShellCount = 0;
  const overloadedCardFieldCounts = [];
  const cardTexts = {};
  const duplicateBlockTexts = [];
  const allCardCandidates = Array.from(root.querySelectorAll(".ant-card, [class*='variantCard'], [class*='card' i]")).filter(function (cn) {
    const cls = String(cn.className || "");
    if (/card-body|card-head|card-extra|card-meta|card-actions|cardHeader|entry-card/i.test(cls)) return false;
    // Skip nested card wrappers inside an already matched outer card
    const parentCard = cn.parentElement ? cn.parentElement.closest(".ant-card, [class*='variantCard']") : null;
    return !parentCard;
  });
  let cardCount = 0;
  for (let ci = 0; ci < allCardCandidates.length; ci++) {
    const cn = allCardCandidates[ci];
    const cr = cn.getBoundingClientRect();
    if (cr.width < 40 || cr.height < 30) continue;
    cardCount++;
    if (ci < 60) {
      const ct = (cn.innerText || "").trim();
      const hasVisual = Boolean(cn.querySelector("canvas, svg, img, table"));
      if (!ct && !hasVisual) {
        emptyCardShellCount++;
      } else if (ct.length >= 25) {
        cardTexts[ct] = (cardTexts[ct] || 0) + 1;
        if (cardTexts[ct] === 2 && duplicateBlockTexts.length < 5) {
          duplicateBlockTexts.push(ct.slice(0, 80));
        }
      }
      const kvCount = cn.querySelectorAll(".ant-descriptions-item, tr, [class*='stat'], [class*='metric']").length;
      if (kvCount > 10) overloadedCardFieldCounts.push(kvCount);
    }
  }
  const cardNodes = allCardCandidates.slice(0, 40);

  // Detect value + unit split across different visual lines (e.g. "1,250" on line 1, "Mbps" or "%" wrapped to line 2)
  const splitValueUnits = [];
  const VALUE_UNIT_INLINE_RE = /^([+-]?\\d[\\d,]*(?:\\.\\d+)?)\\s*(%|ms|s|sec|min|h|B|KB|MB|GB|TB|PB|bps|Kbps|Mbps|Gbps|Tbps|dBm|dB|Hz|MHz|GHz|W|kW|°C|℃|元|万元|亿元|USD|CNY|EUR|台|条|个|次|人|天|小时|分钟|秒|\\/s)$/i;
  const PURE_NUM_RE = /^[+-]?\\d[\\d,]*(?:\\.\\d+)?$/;
  const PURE_UNIT_RE = /^(%|ms|s|sec|min|h|B|KB|MB|GB|TB|PB|bps|Kbps|Mbps|Gbps|Tbps|dBm|dB|Hz|MHz|GHz|W|kW|°C|℃|元|万元|亿元|USD|CNY|EUR|台|条|个|次|人|天|小时|分钟|秒|\\/s)$/i;
  const vuCandidates = Array.from(root.querySelectorAll("span, p, td, div, strong, b, h1, h2, h3, h4")).slice(0, 320);
  for (let vi = 0; vi < vuCandidates.length && splitValueUnits.length < 10; vi++) {
    const el = vuCandidates[vi];
    if (!(el instanceof HTMLElement) || el.closest("svg")) continue;
    const rawTxt = (el.innerText || "").trim();
    if (!rawTxt || rawTxt.length > 32) continue;
    // Case 1: single text node containing "value unit" wrapped onto 2 visual lines
    if (el.children.length === 0 && el.firstChild && el.firstChild.nodeType === 3) {
      const m = rawTxt.replace(/\\s+/g, " ").match(VALUE_UNIT_INLINE_RE);
      if (m) {
        try {
          const textNode = el.firstChild;
          const nodeVal = textNode.nodeValue || "";
          const numIdx = nodeVal.indexOf(m[1]);
          const unitIdx = numIdx >= 0 ? nodeVal.indexOf(m[2], numIdx + m[1].length) : -1;
          if (numIdx >= 0 && unitIdx > numIdx) {
            const rNum = document.createRange();
            rNum.setStart(textNode, numIdx);
            rNum.setEnd(textNode, numIdx + m[1].length);
            const rUnit = document.createRange();
            rUnit.setStart(textNode, unitIdx);
            rUnit.setEnd(textNode, unitIdx + m[2].length);
            const bNum = rNum.getBoundingClientRect();
            const bUnit = rUnit.getBoundingClientRect();
            if (bNum.width > 0 && bUnit.width > 0 && bUnit.top - bNum.top >= 8) {
              splitValueUnits.push({
                text: rawTxt.replace(/\\s+/g, " "),
                valuePart: m[1],
                unitPart: m[2],
                deltaY: Math.round(bUnit.top - bNum.top)
              });
            }
          }
        } catch (_e) {}
      }
    } else if (el.children.length === 2) {
      // Case 2: two adjacent child elements where child 0 is pure number and child 1 is pure unit on a lower line
      const c0 = el.children[0];
      const c1 = el.children[1];
      const t0 = (c0.textContent || "").trim();
      const t1 = (c1.textContent || "").trim();
      if (PURE_NUM_RE.test(t0) && PURE_UNIT_RE.test(t1)) {
        const b0 = c0.getBoundingClientRect();
        const b1 = c1.getBoundingClientRect();
        const dy = b1.top - b0.top;
        if (b0.width > 0 && b1.width > 0 && dy >= Math.max(10, b0.height * 0.6) && b1.top >= b0.bottom - 4) {
          splitValueUnits.push({
            text: t0 + " " + t1,
            valuePart: t0,
            unitPart: t1,
            deltaY: Math.round(dy)
          });
        }
      }
    }
  }
  const actionButtonTexts = Array.from(root.querySelectorAll("button"))
    .map(function (b) { return (b.textContent || "").trim(); })
    .filter(function (t) { return t.length > 0 && t.length <= 24; })
    .slice(0, 30);
  const unregisteredFragments = [];
  const fragMatches = visibleText.match(/<[A-Z][A-Za-z0-9_]+[^>]*>|\\{\\{[^}]+\\}\\}/g) || [];
  for (let fi = 0; fi < fragMatches.length && unregisteredFragments.length < 5; fi++) {
    unregisteredFragments.push(fragMatches[fi]);
  }
  // Measure real orphan grid rows & side-by-side sibling height asymmetry (G25)
  let orphanGridRows = 0;
  let maxSiblingHeightRatio = 1;
  const layoutContainers = Array.from(root.querySelectorAll("div, section, main")).slice(0, 120);
  for (let lci = 0; lci < layoutContainers.length; lci++) {
    const container = layoutContainers[lci];
    const kids = Array.from(container.children).filter(function (ch) {
      const r = ch.getBoundingClientRect();
      return r.width >= 60 && r.height >= 40;
    });
    if (kids.length < 2) continue;
    const cStyle = window.getComputedStyle(container);
    const isGridOrFlex = cStyle.display === "grid" || cStyle.display === "flex" || (container.className || "").indexOf("ant-row") >= 0;
    if (!isGridOrFlex) continue;
    const rects = kids.map(function (k) { return k.getBoundingClientRect(); });
    // Group children into horizontal rows by top coordinate (tolerance 18px)
    const rowsByTop = [];
    for (let ri = 0; ri < rects.length; ri++) {
      const r = rects[ri];
      let placed = false;
      for (let gi = 0; gi < rowsByTop.length; gi++) {
        if (Math.abs(rowsByTop[gi][0].top - r.top) <= 18) {
          rowsByTop[gi].push(r);
          placed = true;
          break;
        }
      }
      if (!placed) rowsByTop.push([r]);
    }
    if (rowsByTop.length >= 2) {
      const firstRowLen = rowsByTop[0].length;
      const lastRow = rowsByTop[rowsByTop.length - 1];
      const containerW = container.getBoundingClientRect().width;
      if (firstRowLen >= 3 && lastRow.length === 1 && containerW > 0 && lastRow[0].width < containerW * 0.65) {
        orphanGridRows++;
      }
    }
    for (let gi = 0; gi < rowsByTop.length; gi++) {
      const rowRects = rowsByTop[gi];
      if (rowRects.length < 2) continue;
      let minH = Infinity, maxH = 0;
      for (let rj = 0; rj < rowRects.length; rj++) {
        if (rowRects[rj].height < minH) minH = rowRects[rj].height;
        if (rowRects[rj].height > maxH) maxH = rowRects[rj].height;
      }
      if (minH >= 40 && maxH / minH > maxSiblingHeightRatio) {
        maxSiblingHeightRatio = Number((maxH / minH).toFixed(2));
      }
    }
  }
  let flatTypography = false;
  if (fontSizes.length >= 5 && tables.length === 0 && root.querySelectorAll("[_echarts_instance_], canvas, svg").length === 0) {
    const sortedFs = fontSizes.slice().sort(function (a, b) { return a - b; });
    const medianFs = sortedFs[Math.floor(sortedFs.length / 2)];
    const maxFs = sortedFs[sortedFs.length - 1];
    if (medianFs > 0 && maxFs / medianFs < 1.15 && boldTextBlocks === 0 && cardNodes.length === 0) {
      flatTypography = true;
    }
  }
  // Detect multi-column tables (>=4 cols) squeezed side-by-side in a horizontal row with sibling panels
  const squeezedSideBySideTables = [];
  if (rootRect.width >= 600) {
    for (let ti = 0; ti < tables.length; ti++) {
      const tbl = tables[ti];
      if (consumedBodyTables.has(tbl)) continue;
      const colCount = tbl.querySelectorAll("thead th").length;
      if (colCount < 4) continue;
      const tblRect = tbl.getBoundingClientRect();
      if (tblRect.width <= 0 || tblRect.width >= rootRect.width * 0.72) continue;
      let cur = tbl.parentElement;
      let depth = 0;
      let foundSideBySide = false;
      while (cur && cur !== root && depth < 8) {
        const parent = cur.parentElement;
        if (parent) {
          const pStyle = window.getComputedStyle(parent);
          const isHorizFlex = pStyle.display === "flex" && pStyle.flexDirection.indexOf("row") === 0;
          const isGrid = pStyle.display === "grid" || (parent.className || "").indexOf("ant-row") >= 0;
          if (isHorizFlex || isGrid) {
            const sibs = Array.from(parent.children).filter(function (ch) {
              const r = ch.getBoundingClientRect();
              return r.width >= 120 && r.height >= 60;
            });
            if (sibs.length >= 2) {
              const curRect = cur.getBoundingClientRect();
              const sameRowSibs = sibs.filter(function (ch) {
                const r = ch.getBoundingClientRect();
                return Math.abs(r.top - curRect.top) <= 60;
              });
              if (sameRowSibs.length >= 2) {
                squeezedSideBySideTables.push({
                  columnCount: colCount,
                  widthPx: Math.round(tblRect.width),
                  rootWidthPx: Math.round(rootRect.width),
                  siblingCount: sameRowSibs.length
                });
                foundSideBySide = true;
                break;
              }
            }
          }
        }
        cur = parent;
        depth++;
      }
      if (foundSideBySide && squeezedSideBySideTables.length >= 5) break;
    }
  }
  const layoutAnomalies = {
    cardCount: cardCount,
    orphanGridRows: orphanGridRows,
    maxSiblingHeightRatio: maxSiblingHeightRatio,
    emptyCardShellCount: emptyCardShellCount,
    duplicateBlockTexts: duplicateBlockTexts,
    overloadedCardFieldCounts: overloadedCardFieldCounts,
    squishedTableColumns: squishedTableColumns,
    squeezedSideBySideTables: squeezedSideBySideTables,
    splitValueUnits: splitValueUnits,
    unregisteredFragments: unregisteredFragments,
    actionButtonTexts: actionButtonTexts,
    flatTypography: flatTypography
  };

  const emptyIndicatorTexts = emptyStateTexts.slice();
  if (/^\\s*(no data|暂无数据|no records|empty)\\s*$/im.test(visibleText)) {
    const match = visibleText.match(/(?:no data|暂无数据|no records|empty)/i);
    if (match && emptyIndicatorTexts.indexOf(match[0]) < 0) {
      emptyIndicatorTexts.push(match[0]);
    }
  }

  const imgEls = Array.from(root.querySelectorAll("img"));
  let loadedImageCount = 0;
  let brokenImageCount = 0;
  for (let ii = 0; ii < imgEls.length; ii++) {
    const im = imgEls[ii];
    if (im.complete && im.naturalWidth > 0) loadedImageCount++;
    else if (im.complete && im.naturalWidth === 0) brokenImageCount++;
  }
  const interactiveControlCount = root.querySelectorAll(
    "input, select, textarea, button, .ant-select, .ant-input, .ant-picker"
  ).length;
  const largeSvgCount = Array.from(root.querySelectorAll("svg")).filter(function (svg) {
    if (svg.closest(".anticon, [_echarts_instance_]")) return false;
    const sr = svg.getBoundingClientRect();
    return sr.width >= 48 && sr.height >= 24;
  }).length;

  const horizontalOverflows = [];
  const overflowCandidates = [root].concat(Array.from(root.querySelectorAll("*")).slice(0, 400));
  for (let oi = 0; oi < overflowCandidates.length; oi++) {
    const el = overflowCandidates[oi];
    if (!(el instanceof HTMLElement)) continue;
    const style = window.getComputedStyle(el);
    // Intentional single-line ellipsis truncation is tracked separately by truncatedTexts
    if (style.textOverflow === "ellipsis") continue;
    // Scrollable containers (overflowX: auto/scroll, e.g. wide tables) are intentionally scrollable, not hard clipped
    const isClippedOverflow =
      style.overflowX === "hidden" ||
      style.overflowX === "clip";
    const diff = el.scrollWidth - el.clientWidth;
    if (el.clientWidth > 30 && diff >= 16 && isClippedOverflow) {
      if (el.clientHeight < 12) continue;
      horizontalOverflows.push({
        tag: el.tagName.toLowerCase(),
        className: String(el.className || "").slice(0, 80),
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        overflowPx: diff
      });
      if (horizontalOverflows.length >= 10) break;
    }
  }

  let verticalStackMetrics = null;
  const peerContainers = Array.from(root.querySelectorAll(".ant-card, [_echarts_instance_]")).filter(
    function (el) {
      const r = el.getBoundingClientRect();
      return r.width > 40 && r.height > 40;
    }
  );
  if (peerContainers.length >= 3 && rootRect.width > 400) {
    const rects = peerContainers.map(function (el) { return el.getBoundingClientRect(); });
    let stackedPairs = 0;
    for (let pi = 1; pi < rects.length; pi++) {
      if (rects[pi].top >= rects[pi - 1].bottom - 8) stackedPairs++;
    }
    const stackedVertically = stackedPairs >= rects.length - 1;
    let widthSum = 0;
    let maxRight = 0;
    for (let pi = 0; pi < rects.length; pi++) {
      widthSum += rects[pi].width;
      const rightRel = rects[pi].right - rootRect.left;
      if (rightRel > maxRight) maxRight = rightRel;
    }
    const avgWidth = widthSum / rects.length;
    const rightWhitespaceRatio = Math.max(0, 1 - maxRight / rootRect.width);
    verticalStackMetrics = {
      peerCount: rects.length,
      stackedVertically: stackedVertically,
      containerWidth: rootRect.width,
      avgWidthRatio: avgWidth / rootRect.width,
      rightWhitespaceRatio: rightWhitespaceRatio
    };
  }

  const echartsGlobal = window.__EVAL_ECHARTS__;
  const chartElements = Array.from(root.querySelectorAll("[_echarts_instance_]"));
  if (chartElements.length === 0) {
    const canvases = Array.from(root.querySelectorAll("canvas"));
    for (let ci = 0; ci < canvases.length; ci++) {
      const r = canvases[ci].getBoundingClientRect();
      if (r.width >= 60 && r.height >= 40) {
        chartElements.push(canvases[ci].parentElement || canvases[ci]);
      }
    }
  }

  function parseNumericValue(rawVal) {
    if (typeof rawVal === "number") {
      return { num: Number.isFinite(rawVal) ? rawVal : null, nonNumericStr: null };
    }
    if (typeof rawVal === "string") {
      const trimmed = rawVal.trim();
      if (!trimmed) return { num: null, nonNumericStr: null };
      const n = Number(trimmed);
      if (Number.isFinite(n)) return { num: n, nonNumericStr: null };
      return { num: null, nonNumericStr: trimmed };
    }
    if (Array.isArray(rawVal) && rawVal.length > 0) {
      const candidate = rawVal.length >= 3 ? rawVal[2] : rawVal[rawVal.length - 1];
      return parseNumericValue(candidate);
    }
    if (rawVal && typeof rawVal === "object" && "value" in rawVal) {
      return parseNumericValue(rawVal.value);
    }
    return { num: null, nonNumericStr: null };
  }

  function summarizeChartOption(opt) {
    const rawSeries = Array.isArray(opt.series)
      ? opt.series
      : opt.series
        ? [opt.series]
        : [];

    let datasetSource = null;
    const ds = opt.dataset;
    const firstDs = Array.isArray(ds) ? ds[0] : ds;
    if (firstDs && typeof firstDs === "object" && Array.isArray(firstDs.source)) {
      datasetSource = firstDs.source;
    }

    const series = rawSeries.map(function (s, idx) {
      const type = String(s.type || "unknown");
      const name = typeof s.name === "string" ? s.name : undefined;
      let rawData = Array.isArray(s.data) ? s.data : [];

      if (rawData.length === 0 && datasetSource && datasetSource.length > 1) {
        const seriesLayoutBy = String(s.seriesLayoutBy || "column");
        if (seriesLayoutBy === "row") {
          const row = datasetSource[idx + 1];
          if (Array.isArray(row)) rawData = row.slice(1);
        } else {
          rawData = datasetSource.slice(1).map(function (row) {
            return Array.isArray(row) ? row[idx + 1] : null;
          });
        }
      }

      let validNumericPoints = 0;
      let nullOrNaNPoints = 0;
      let zeroCount = 0;
      let negativeCount = 0;
      let minValue = null;
      let maxValue = null;
      let sumValue = 0;
      const distinct = new Set();
      const nonNumericStringSamples = [];
      const sampleValues = [];

      for (let di = 0; di < rawData.length; di++) {
        const parsed = parseNumericValue(rawData[di]);
        if (parsed.num !== null) {
          validNumericPoints++;
          distinct.add(parsed.num);
          sumValue += parsed.num;
          if (parsed.num === 0) zeroCount++;
          if (parsed.num < 0) negativeCount++;
          if (minValue === null || parsed.num < minValue) minValue = parsed.num;
          if (maxValue === null || parsed.num > maxValue) maxValue = parsed.num;
          if (sampleValues.length < 24) sampleValues.push(parsed.num);
        } else {
          nullOrNaNPoints++;
          if (parsed.nonNumericStr && nonNumericStringSamples.length < 8) {
            nonNumericStringSamples.push(parsed.nonNumericStr);
          }
          if (sampleValues.length < 24) sampleValues.push(parsed.nonNumericStr || null);
        }
      }

      return {
        index: idx,
        type: type,
        name: name,
        color: typeof s.color === "string"
          ? s.color
          : s.itemStyle && typeof s.itemStyle.color === "string"
            ? s.itemStyle.color
            : s.lineStyle && typeof s.lineStyle.color === "string"
              ? s.lineStyle.color
              : s.areaStyle && typeof s.areaStyle.color === "string"
                ? s.areaStyle.color
                : Array.isArray(opt.color) && typeof opt.color[idx % opt.color.length] === "string"
                  ? opt.color[idx % opt.color.length]
                  : undefined,
        yAxisIndex: typeof s.yAxisIndex === "number" ? s.yAxisIndex : 0,
        totalPoints: rawData.length,
        validNumericPoints: validNumericPoints,
        nullOrNaNPoints: nullOrNaNPoints,
        nonNumericStringSamples: nonNumericStringSamples,
        zeroCount: zeroCount,
        negativeCount: negativeCount,
        distinctValueCount: distinct.size,
        minValue: minValue,
        maxValue: maxValue,
        sumValue: sumValue,
        sampleValues: sampleValues
      };
    });

    const axes = [];
    const axisKeys = ["xAxis", "yAxis"];
    for (let ak = 0; ak < axisKeys.length; ak++) {
      const axisKey = axisKeys[ak];
      const rawAxis = opt[axisKey];
      const list = Array.isArray(rawAxis)
        ? rawAxis
        : rawAxis && typeof rawAxis === "object"
          ? [rawAxis]
          : [];
      for (let ai = 0; ai < list.length; ai++) {
        const a = list[ai];
        let categories = Array.isArray(a.data)
          ? a.data.map(function (d) {
              return d && typeof d === "object" && "value" in d
                ? String(d.value == null ? "" : d.value)
                : String(d == null ? "" : d);
            })
          : [];
        if (categories.length === 0 && a.type === "category" && datasetSource && datasetSource.length > 0) {
          const firstRow = datasetSource[0];
          if (Array.isArray(firstRow) && firstRow.length > 1) {
            categories = firstRow.slice(1).map(function (v) { return String(v == null ? "" : v); });
          }
        }
        const explicitMin = typeof a.min === "number" ? a.min : undefined;
        const axisLabel = a.axisLabel || undefined;
        axes.push({
          axis: axisKey === "xAxis" ? "x" : "y",
          type: String(a.type || (categories.length > 0 ? "category" : "value")),
          name: typeof a.name === "string" ? a.name : undefined,
          categories: categories.slice(0, 60),
          categoryCount: categories.length,
          hasExplicitNonZeroMin: explicitMin !== undefined && explicitMin !== 0,
          explicitMin: explicitMin,
          labelRotate: axisLabel && typeof axisLabel.rotate === "number" ? axisLabel.rotate : undefined,
          hasFormatter: Boolean(axisLabel && axisLabel.formatter)
        });
      }
    }

    const rawLegend = opt.legend;
    const legendList = Array.isArray(rawLegend)
      ? rawLegend
      : rawLegend && typeof rawLegend === "object"
        ? [rawLegend]
        : [];
    const activeLegend = legendList.find(function (l) { return l.show !== false; });
    const legendItemCount = activeLegend && Array.isArray(activeLegend.data)
      ? activeLegend.data.length
      : activeLegend
        ? series.length
        : 0;

    const rawTitle = opt.title;
    const titleObj = Array.isArray(rawTitle) ? rawTitle[0] : rawTitle;
    const titleText =
      titleObj && typeof titleObj === "object" && typeof titleObj.text === "string"
        ? titleObj.text
        : undefined;

    return {
      titleText: titleText,
      hasLegend: Boolean(activeLegend),
      legendItemCount: legendItemCount,
      series: series,
      axes: axes,
      hasTooltip: Boolean(opt.tooltip)
    };
  }

  const charts = chartElements.map(function (chartEl, idx) {
    const rect = chartEl.getBoundingClientRect();
    const svgEl = chartEl.querySelector("svg");
    const canvasEl = chartEl.querySelector("canvas");
    const renderer = svgEl ? "svg" : canvasEl ? "canvas" : "unknown";
    const ariaLabel = chartEl.getAttribute("aria-label") || undefined;

    let hasEChartsInstance = false;
    let optionSummary = undefined;
    let zrStats = undefined;

    const inst = echartsGlobal && typeof echartsGlobal.getInstanceByDom === "function"
      ? echartsGlobal.getInstanceByDom(chartEl)
      : undefined;

    if (inst) {
      hasEChartsInstance = true;
      try {
        const opt = inst.getOption && inst.getOption();
        if (opt && typeof opt === "object") {
          optionSummary = summarizeChartOption(opt);
        }
      } catch (_e) {}

      try {
        const zr = inst.getZr && inst.getZr();
        const list = (zr && zr.storage && zr.storage.getDisplayList && zr.storage.getDisplayList()) || [];
        let dataGraphicCount = 0;
        let lineGraphicCount = 0;
        let symbolGraphicCount = 0;
        let barGraphicCount = 0;
        let sectorGraphicCount = 0;
        const renderedAxisTicks = [];
        const textBoxes = [];

        for (let li = 0; li < list.length; li++) {
          const el = list[li];
          if (el.ignore || el.invisible) continue;
          const style = el.style;
          if (style && style.opacity === 0) continue;

          const elType = String(el.type || "");
          const textContent = style && typeof style.text === "string" ? style.text.trim() : "";

          if ((elType === "tspan" || elType === "text") && textContent) {
            let box = null;
            if (typeof el.getBoundingRect === "function") {
              const lb = el.getBoundingRect();
              const tr = typeof el.getComputedTransform === "function" ? el.getComputedTransform() : el.transform;
              if (lb && Number.isFinite(lb.width) && lb.width > 0 && lb.height > 0) {
                if (Array.isArray(tr) && tr.length >= 6) {
                  const a = tr[0], b = tr[1], c = tr[2], d = tr[3], e = tr[4], f = tr[5];
                  const xs = [
                    a * lb.x + c * lb.y + e,
                    a * (lb.x + lb.width) + c * lb.y + e,
                    a * lb.x + c * (lb.y + lb.height) + e,
                    a * (lb.x + lb.width) + c * (lb.y + lb.height) + e
                  ];
                  const ys = [
                    b * lb.x + d * lb.y + f,
                    b * (lb.x + lb.width) + d * lb.y + f,
                    b * lb.x + d * (lb.y + lb.height) + f,
                    b * (lb.x + lb.width) + d * (lb.y + lb.height) + f
                  ];
                  const minX = Math.min.apply(null, xs);
                  const maxX = Math.max.apply(null, xs);
                  const minY = Math.min.apply(null, ys);
                  const maxY = Math.max.apply(null, ys);
                  box = { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
                } else if (typeof el.getTransformedBoundingRect === "function") {
                  const tb = el.getTransformedBoundingRect();
                  if (tb && Number.isFinite(tb.width) && tb.width > 0 && tb.height > 0) {
                    box = { x: tb.x, y: tb.y, width: tb.width, height: tb.height };
                  }
                } else {
                  box = { x: lb.x, y: lb.y, width: lb.width, height: lb.height };
                }
              }
            }

            if (box && textBoxes.length < 150) {
              textBoxes.push({
                text: textContent.slice(0, 120),
                x: Number(box.x.toFixed(1)),
                y: Number(box.y.toFixed(1)),
                width: Number(box.width.toFixed(1)),
                height: Number(box.height.toFixed(1)),
                role: "unknown"
              });
              if (renderedAxisTicks.length < 40 && textContent.length <= 32) {
                renderedAxisTicks.push(textContent);
              }
            }
          } else if (
            elType === "rect" ||
            elType === "sector" ||
            elType === "polyline" ||
            elType === "polygon" ||
            elType === "ec-polyline" ||
            elType === "ec-polygon" ||
            elType === "bezier-curve" ||
            elType === "circle" ||
            elType === "path"
          ) {
            const fill = style && style.fill;
            const stroke = style && style.stroke;
            const lineWidth = style && style.lineWidth !== undefined ? Number(style.lineWidth) : 1;
            const hasFill = Boolean(fill && fill !== "none" && fill !== "transparent" && fill !== "rgba(0,0,0,0)" && fill !== "rgba(0, 0, 0, 0)");
            const hasStroke = Boolean(stroke && stroke !== "none" && stroke !== "transparent" && lineWidth > 0);
            const hasPaint = hasFill || hasStroke;
            if (hasPaint) {
              dataGraphicCount++;
              const anid = String(el.anid || "");
              let isSmallPathSymbol = false;
              if (elType === "path" && typeof el.getBoundingRect === "function") {
                const pb = el.getBoundingRect();
                if (pb && pb.width > 0 && pb.height > 0 && pb.width <= 24 && pb.height <= 24) {
                  isSmallPathSymbol = true;
                }
              }
              const isSymbol = elType === "circle" || /symbol/i.test(anid) || isSmallPathSymbol;
              const isLineLike = /polyline|polygon|bezier-curve/i.test(elType) && (hasStroke || (elType.indexOf("polygon") >= 0 && hasFill));
              if (isLineLike) lineGraphicCount++;
              else if (isSymbol) symbolGraphicCount++;
              if (elType === "sector" && hasFill) {
                sectorGraphicCount++;
              } else if (elType === "rect" && hasFill) {
                const rb = typeof el.getBoundingRect === "function" ? el.getBoundingRect() : null;
                const isLegendOrBg = /legend|background|tooltip/i.test(anid) || (rb && rb.width > rect.width * 0.9 && rb.height > rect.height * 0.9);
                if (!isLegendOrBg && (!rb || (rb.width >= 2 && rb.height >= 2))) {
                  barGraphicCount++;
                }
              }
            }
          }
        }

        zrStats = {
          displayCount: list.length,
          dataGraphicCount: dataGraphicCount,
          lineGraphicCount: lineGraphicCount,
          symbolGraphicCount: symbolGraphicCount,
          barGraphicCount: barGraphicCount,
          sectorGraphicCount: sectorGraphicCount,
          renderedAxisTicks: renderedAxisTicks,
          textBoxes: textBoxes
        };
      } catch (_e) {}
    }

    let svgStats = undefined;
    if (svgEl) {
      const svgRect = svgEl.getBoundingClientRect();
      const graphicCount = svgEl.querySelectorAll("path, rect, circle, polygon, polyline").length;
      const textBoxes = [];
      const textEls = Array.from(svgEl.querySelectorAll("text")).slice(0, 150);
      for (let ti = 0; ti < textEls.length; ti++) {
        const text = (textEls[ti].textContent || "").trim();
        if (!text) continue;
        const tr = textEls[ti].getBoundingClientRect();
        if (tr.width <= 0 || tr.height <= 0) continue;
        textBoxes.push({
          text: text.slice(0, 120),
          x: Number((tr.left - svgRect.left).toFixed(1)),
          y: Number((tr.top - svgRect.top).toFixed(1)),
          width: Number(tr.width.toFixed(1)),
          height: Number(tr.height.toFixed(1)),
          role: "unknown"
        });
      }
      svgStats = { graphicCount: graphicCount, textBoxes: textBoxes };
    }

    let canvasStats = undefined;
    if (canvasEl instanceof HTMLCanvasElement && canvasEl.width > 0 && canvasEl.height > 0) {
      try {
        const ctx2d = canvasEl.getContext("2d", { willReadFrequently: true });
        if (ctx2d) {
          const img = ctx2d.getImageData(0, 0, canvasEl.width, canvasEl.height);
          const data = img.data;
          let sampled = 0;
          let nonEmpty = 0;
          const bgR = data[0] == null ? 255 : data[0];
          const bgG = data[1] == null ? 255 : data[1];
          const bgB = data[2] == null ? 255 : data[2];
          const bgA = data[3] == null ? 0 : data[3];
          for (let i = 0; i < data.length; i += 16) {
            sampled++;
            const a = data[i + 3];
            if (a === 0 && bgA === 0) continue;
            const diff =
              Math.abs(data[i] - bgR) +
              Math.abs(data[i + 1] - bgG) +
              Math.abs(data[i + 2] - bgB) +
              Math.abs(a - bgA);
            if (diff > 24) nonEmpty++;
          }
          canvasStats = {
            nonEmptyPixelRatio: sampled > 0 ? nonEmpty / sampled : 0,
            sampledPixels: sampled,
            width: canvasEl.width,
            height: canvasEl.height
          };
        }
      } catch (_e) {}
    }

    return {
      index: idx,
      renderer: renderer,
      width: Number(rect.width.toFixed(1)),
      height: Number(rect.height.toFixed(1)),
      hasEChartsInstance: hasEChartsInstance,
      ariaLabel: ariaLabel,
      optionSummary: optionSummary,
      zrStats: zrStats,
      svgStats: svgStats,
      canvasStats: canvasStats
    };
  });

  return {
    fixtureId: id,
    containerRect: {
      width: Number(rootRect.width.toFixed(1)),
      height: Number(rootRect.height.toFixed(1))
    },
    hasRenderError: hasRenderError,
    renderErrorText: renderErrorText,
    visibleText: visibleText,
    visibleTextLength: visibleText.length,
    textNodes: domTextNodes,
    tableStats: {
      tableCount: tables.length,
      dataRowCount: dataRowCount,
      emptyStateCount: emptyNodes.length,
      emptyStateTexts: emptyStateTexts.slice(0, 5),
      tables: tableInstances,
      columns: tableColumns,
      paginationTotal: paginationTotal
    },
    mediaStats: {
      imageCount: imgEls.length,
      loadedImageCount: loadedImageCount,
      brokenImageCount: brokenImageCount,
      interactiveControlCount: interactiveControlCount,
      largeSvgCount: largeSvgCount
    },
    badges: badges,
    truncatedTexts: truncatedTexts,
    lowContrastSamples: lowContrastSamples,
    layoutAnomalies: layoutAnomalies,
    emptyIndicatorTexts: emptyIndicatorTexts.slice(0, 5),
    horizontalOverflows: horizontalOverflows,
    verticalStackMetrics: verticalStackMetrics,
    charts: charts
  };
`,
) as (arg: { sel: string; id: string }) => Omit<ProbeSnapshot, "consoleWarnings" | "pageErrors" | "probeDurationMs"> | null;

/**
 * Pure browser-side probe function executed via `page.evaluate`.
 * Zero OpenUI-specific dependencies — portable to any Playwright + React/AntD/ECharts page.
 *
 * If the host page exposes `window.__EVAL_ECHARTS__ = echarts`, it extracts full ECharts
 * `getOption()` + ZRender `getZr().storage.getDisplayList()` transformed bounding rects.
 * Otherwise it gracefully degrades to SVG `<text>` `getBBox()` + Canvas pixel buffer + DOM inspection.
 */
export async function probeElementInPage(
  page: Page,
  selector: string,
  fixtureId: string,
  consoleWarnings: string[],
  pageErrors: string[],
): Promise<ProbeSnapshot | null> {
  const start = Date.now();
  const raw = await page.evaluate(BROWSER_PROBE_FN, { sel: selector, id: fixtureId });

  if (!raw) return null;
  return {
    ...raw,
    consoleWarnings: [...consoleWarnings],
    pageErrors: [...pageErrors],
    probeDurationMs: Date.now() - start,
  };
}

/**
 * Opens the rendered report once in headless Chromium, collects structured DOM/ECharts/ZRender/Canvas
 * probes for every fixture, and optionally captures PNG screenshots in the same pass.
 */
export async function captureAndProbeFixtures(
  options: CaptureAndProbeOptions,
  onProgress?: (done: number, total: number) => void,
): Promise<{ results: FixtureCaptureAndProbeResult[]; degraded: boolean }> {
  const {
    reportUrl,
    fixtureIds,
    screenshotsDir,
    captureScreenshots = screenshotsDir ? "always" : "none",
    containerSelector = (id) => `[data-fixture-id="${id}"] .preview-shell`,
    disableAnimation = true,
    chartRenderer,
    waitMs = disableAnimation ? 150 : 500,
    viewport = { width: 1600, height: 900 },
  } = options;

  if (captureScreenshots === "always" && screenshotsDir) {
    mkdirSync(screenshotsDir, { recursive: true });
  }

  const playwright = await importPlaywright();
  const browser: Browser = await playwright.chromium.launch({ headless: true });

  let degraded = false;
  const results: FixtureCaptureAndProbeResult[] = [];

  try {
    const page: Page = await browser.newPage();
    await page.setViewportSize(viewport);

    // Inject eval harness runtime flags before page scripts run (zero prod side-effects)
    await page.addInitScript(
      ({ noAnim, renderer }: { noAnim: boolean; renderer?: string }) => {
        const w = window as unknown as Record<string, unknown>;
        w["__EVAL_ECHARTS_CONFIG__"] = {
          disableAnimation: noAnim,
          enableAria: true,
          ...(renderer ? { renderer } : {}),
        };
      },
      { noAnim: disableAnimation, renderer: chartRenderer },
    );

    const consoleWarnings: string[] = [];
    const pageErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "warning" || msg.type() === "error") {
        consoleWarnings.push(msg.text());
      }
    });
    page.on("pageerror", (err) => {
      pageErrors.push(err.message);
    });

    await page.goto(reportUrl, { waitUntil: "networkidle" });
    if (waitMs > 0) {
      await page.waitForTimeout(waitMs);
    }

    for (let i = 0; i < fixtureIds.length; i++) {
      const fixtureId = fixtureIds[i]!;
      const selector = containerSelector(fixtureId);
      const screenshotPath =
        captureScreenshots === "always" && screenshotsDir
          ? resolve(screenshotsDir, `${fixtureId}.png`)
          : null;

      try {
        const locator = page.locator(selector);
        const count = await locator.count();
        if (count === 0) {
          results.push({
            fixtureId,
            screenshotPath: null,
            probe: null,
            error: "Element not found in report page",
          });
          degraded = true;
        } else {
          const probe = await probeElementInPage(
            page,
            selector,
            fixtureId,
            consoleWarnings,
            pageErrors,
          );
          if (screenshotPath) {
            await locator.screenshot({ path: screenshotPath });
          }
          results.push({ fixtureId, screenshotPath, probe });
        }
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        results.push({ fixtureId, screenshotPath: null, probe: null, error });
        degraded = true;
      }

      onProgress?.(i + 1, fixtureIds.length);
    }
  } finally {
    await browser.close();
  }

  return { results, degraded };
}
