import { describe, expect, it } from "vitest";
import { aggregateFailingPatterns, computeOverallScore } from "./failing-patterns.ts";
import type { JudgeScore } from "./types.ts";

function makeScore(fixtureId: string, overrides: Partial<JudgeScore> = {}): JudgeScore {
  return {
    fixtureId,
    data_accuracy: 3,
    intent_fulfillment: 3,
    visual_layout: 3,
    overall: 10,
    feedback: "无明显问题",
    visual_issues: [],
    screenshotPath: null,
    degraded: false,
    ...overrides,
  };
}

describe("aggregateFailingPatterns", () => {
  it("returns empty array when no scores", () => {
    expect(aggregateFailingPatterns([])).toEqual([]);
  });

  it("returns empty array when all scores are high", () => {
    const scores = [makeScore("a"), makeScore("b"), makeScore("c")];
    expect(aggregateFailingPatterns(scores)).toEqual([]);
  });

  it("identifies intent_fulfillment pattern when multiple fixtures have low intent scores", () => {
    const scores = [
      makeScore("a", { intent_fulfillment: 0, overall: 3 }),
      makeScore("b", { intent_fulfillment: 1, overall: 5 }),
      makeScore("c"),
    ];
    const patterns = aggregateFailingPatterns(scores);
    const intentPattern = patterns.find((p) => p.pattern === "User intent or visualization mismatch");
    expect(intentPattern).toBeDefined();
    expect(intentPattern!.affected_fixtures).toContain("a");
    expect(intentPattern!.affected_fixtures).toContain("b");
    expect(intentPattern!.affected_fixtures).not.toContain("c");
  });

  it("identifies data_accuracy pattern", () => {
    const scores = [
      makeScore("x", { data_accuracy: 0, overall: 1 }),
      makeScore("y"),
    ];
    const patterns = aggregateFailingPatterns(scores);
    const dataPattern = patterns.find((p) => p.pattern === "Data accuracy or completeness defect");
    expect(dataPattern).toBeDefined();
    expect(dataPattern!.affected_fixtures).toEqual(["x"]);
  });

  it("identifies visual_layout pattern", () => {
    const scores = [makeScore("layout", { visual_layout: 0, overall: 4 })];
    const patterns = aggregateFailingPatterns(scores);
    expect(patterns.some((p) => p.pattern === "Visual layout or readability issue")).toBe(true);
  });

  it("creates issue-specific patterns from repeated visual issue tags", () => {
    const scores = [
      makeScore("a", { visual_layout: 1, overall: 5, visual_issues: ["overlap"] }),
      makeScore("b", { visual_layout: 2, overall: 6, visual_issues: ["overlap", "crowded"] }),
      makeScore("c", { visual_issues: ["crowded"] }),
    ];

    const patterns = aggregateFailingPatterns(scores);
    const overlap = patterns.find((p) => p.pattern === "Visual overlap");
    const crowded = patterns.find((p) => p.pattern === "Visual crowding");

    expect(overlap?.affected_fixtures).toEqual(["a", "b"]);
    expect(crowded?.affected_fixtures).toEqual(["b", "c"]);
  });

  it("sorts patterns by avg_score_impact descending", () => {
    const scores = [
      makeScore("a", { intent_fulfillment: 0, data_accuracy: 0, overall: 1 }),
    ];
    const patterns = aggregateFailingPatterns(scores);
    for (let i = 1; i < patterns.length; i++) {
      expect(patterns[i - 1]!.avg_score_impact).toBeGreaterThanOrEqual(patterns[i]!.avg_score_impact);
    }
  });

  it("includes agent_hint and likely_cause for each pattern", () => {
    const scores = [makeScore("a", { intent_fulfillment: 0, overall: 3 })];
    const patterns = aggregateFailingPatterns(scores);
    for (const p of patterns) {
      expect(p.agent_hint).toBeTruthy();
      expect(p.likely_cause).toBeTruthy();
    }
  });
});

describe("computeOverallScore", () => {
  it("returns 0 for empty array", () => {
    expect(computeOverallScore([])).toBe(0);
  });

  it("returns the single score for one fixture", () => {
    expect(computeOverallScore([makeScore("a", { overall: 7 })])).toBe(7);
  });

  it("returns the average for multiple fixtures", () => {
    const scores = [makeScore("a", { overall: 6 }), makeScore("b", { overall: 8 })];
    expect(computeOverallScore(scores)).toBe(7);
  });
});
