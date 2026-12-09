import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rmSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

const { invokeRunner } = vi.hoisted(() => ({
  invokeRunner: vi.fn(),
}));

vi.mock("../llm.ts", () => ({
  invokeRunner,
  resolveRunnerType: vi.fn(() => "codex"),
  resolveModel: vi.fn(() => "test-model"),
  resolveTextModel: vi.fn(() => "test-text-model"),
}));

import { judgeFixture, judgeFixtures, makeFailedFixtureScore } from "../index.ts";
import { DEFAULT_RUBRIC, buildJudgeSystemPrompt } from "../rubric.ts";

describe("makeFailedFixtureScore", () => {
  it("synthesizes a zero score with the failure reason in feedback", () => {
    const score = makeFailedFixtureScore("paginated-list", "/tmp/shot.png", "expected 0 errors but got 5");
    expect(score).toEqual({
      fixtureId: "paginated-list",
      data_accuracy: 0,
      intent_fulfillment: 0,
      visual_layout: 0,
      overall: 0,
      feedback: "[渲染门禁失败] expected 0 errors but got 5",
      visual_issues: [],
      screenshotPath: "/tmp/shot.png",
      degraded: false,
    });
  });

  it("falls back to a generic feedback string when no reason is provided", () => {
    const score = makeFailedFixtureScore("schema-x", null, undefined);
    expect(score.feedback).toBe("[渲染门禁失败] 解析或渲染失败");
    expect(score.screenshotPath).toBeNull();
  });
});

describe("buildJudgeSystemPrompt", () => {
  it("documents 3 weighted dimensions (50/35/15) and Chinese defects-only feedback", () => {
    expect(DEFAULT_RUBRIC).toContain("\"data_accuracy\"");
    expect(DEFAULT_RUBRIC).toContain("\"intent_fulfillment\"");
    expect(DEFAULT_RUBRIC).toContain("\"visual_layout\"");
    expect(DEFAULT_RUBRIC).toContain("权重 50%");
    expect(DEFAULT_RUBRIC).toContain("权重 35%");
    expect(DEFAULT_RUBRIC).toContain("权重 15%");
    expect(DEFAULT_RUBRIC).toContain("只直接说明错误点");
    expect(DEFAULT_RUBRIC).toContain("无明显问题");
  });

  it("documents weakness gating, 20-card proliferation, value-unit line breaks, and scrollable tables", () => {
    expect(DEFAULT_RUBRIC).toContain("短板熔断");
    expect(DEFAULT_RUBRIC).toContain("20 张 Card");
    expect(DEFAULT_RUBRIC).toContain("数值与单位发生错行换行");
    expect(DEFAULT_RUBRIC).toContain("overflow: auto/scroll");
  });

  it("documents hard gate rules for empty states, missing chart graphics, and standard '-' placeholders", () => {
    expect(DEFAULT_RUBRIC).toContain("红线闸门");
    expect(DEFAULT_RUBRIC).toContain("No data");
    expect(DEFAULT_RUBRIC).toContain("标准占位符");
    expect(DEFAULT_RUBRIC).toContain("柱图 0 柱子");
    expect(DEFAULT_RUBRIC).toContain("evalHints");
  });

  it("appends case-specific hints after the base rubric", () => {
    const prompt = buildJudgeSystemPrompt(undefined, ["Use Mbps for bandwidth", "Prefer vertical card scan order"]);
    expect(prompt).toContain("## Case-specific hints");
    expect(prompt).toContain("- Use Mbps for bandwidth");
    expect(prompt).toContain("- Prefer vertical card scan order");
  });
});

describe("judge cache", () => {
  const cacheDir = resolve(__dirname, "..", "..", ".judge-cache");

  beforeEach(() => {
    invokeRunner.mockReset();
    if (existsSync(cacheDir)) rmSync(cacheDir, { recursive: true, force: true });
  });

  afterEach(() => {
    if (existsSync(cacheDir)) rmSync(cacheDir, { recursive: true, force: true });
  });

  const okResponse = JSON.stringify({
    data_accuracy: 3, intent_fulfillment: 3, visual_layout: 3, overall: 10, feedback: "无明显问题",
  });

  it("returns cached result on second identical call without invoking runner again", async () => {
    invokeRunner.mockResolvedValue(okResponse);
    const input = { fixtureId: "x", dsl: "root = Gauge()", dataModel: {}, screenshotPath: null };
    await judgeFixture(input);
    await judgeFixture(input);
    expect(invokeRunner).toHaveBeenCalledTimes(1);
  });

  it("misses cache when rubric changes (different evalHints)", async () => {
    invokeRunner.mockResolvedValue(okResponse);
    const base = { fixtureId: "y", dsl: "root = Gauge()", dataModel: {}, screenshotPath: null };
    await judgeFixture({ ...base, evalHints: ["hint-A"] });
    await judgeFixture({ ...base, evalHints: ["hint-B"] });
    expect(invokeRunner).toHaveBeenCalledTimes(2);
  });

  it("misses cache when DSL changes", async () => {
    invokeRunner.mockResolvedValue(okResponse);
    const base = { fixtureId: "z", dataModel: {}, screenshotPath: null };
    await judgeFixture({ ...base, dsl: "root = A()" });
    await judgeFixture({ ...base, dsl: "root = B()" });
    expect(invokeRunner).toHaveBeenCalledTimes(2);
  });
});

describe("judgeFixture", () => {
  const cacheDir = resolve(__dirname, "..", "..", ".judge-cache");

  beforeEach(() => {
    invokeRunner.mockReset();
    if (existsSync(cacheDir)) rmSync(cacheDir, { recursive: true, force: true });
  });

  afterEach(() => {
    if (existsSync(cacheDir)) rmSync(cacheDir, { recursive: true, force: true });
  });

  it("normalizes visual_issues against the supported allowlist", async () => {
    invokeRunner.mockResolvedValue(`{
      "data_accuracy": 2,
      "intent_fulfillment": 3,
      "visual_layout": 1,
      "overall": 7,
      "feedback": "图表中心标签重叠",
      "visual_issues": [" overlap ", "bad-tag", "clipped", 42]
    }`);

    const score = await judgeFixture({
      fixtureId: "percentage-as-decimal",
      dsl: "root = Gauge()",
      dataModel: {},
      screenshotPath: null,
    });

    expect(score.visual_issues).toEqual(["overlap", "clipped"]);
  });

  it("runs judges concurrently with a bounded pool, preserving input order", async () => {
    const previousConcurrency = process.env["EVAL_JUDGE_CONCURRENCY"];
    process.env["EVAL_JUDGE_CONCURRENCY"] = "3";

    let active = 0;
    let peak = 0;

    invokeRunner.mockImplementation(async (_type: unknown, runnerInput: { fixtureId: string }) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 20));
      active--;
      return JSON.stringify({
        data_accuracy: 3,
        intent_fulfillment: 3,
        visual_layout: 3,
        overall: Number(runnerInput.fixtureId.replace("f", "")),
        feedback: runnerInput.fixtureId,
      });
    });

    const inputs = Array.from({ length: 8 }, (_, i) => ({
      fixtureId: `f${i}`,
      dsl: `root = X${i}()`, // unique per fixture so each gets its own cache key
      dataModel: {},
      screenshotPath: null,
    }));

    const results = await judgeFixtures(inputs);

    expect(results.map((r) => r.fixtureId)).toEqual(["f0", "f1", "f2", "f3", "f4", "f5", "f6", "f7"]);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(3);

    if (previousConcurrency === undefined) delete process.env["EVAL_JUDGE_CONCURRENCY"];
    else process.env["EVAL_JUDGE_CONCURRENCY"] = previousConcurrency;
  });

  it("defaults visual_issues to an empty array when omitted", async () => {
    invokeRunner.mockResolvedValue(`{
      "data_accuracy": 3,
      "intent_fulfillment": 3,
      "visual_layout": 2,
      "overall": 9,
      "feedback": "卡片间距略不均"
    }`);

    const score = await judgeFixture({
      fixtureId: "byte-large-values",
      dsl: "root = Dashboard()",
      dataModel: {},
      screenshotPath: null,
    });

    expect(score.visual_issues).toEqual([]);
  });
});
