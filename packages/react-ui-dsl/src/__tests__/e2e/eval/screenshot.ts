import {
  captureAndProbeFixtures,
  type CaptureAndProbeOptions,
  type FixtureCaptureAndProbeResult,
  type ProbeSnapshot,
} from "./judge/index.ts";

export type { ProbeSnapshot };

export interface ScreenshotOptions {
  reportUrl: string;
  screenshotsDir: string;
  fixtureIds: string[];
  waitMs?: number;
  captureScreenshots?: "always" | "none";
  chartRenderer?: "canvas" | "svg";
  disableAnimation?: boolean;
}

export interface ScreenshotResult {
  fixtureId: string;
  screenshotPath: string | null;
  probe?: ProbeSnapshot | null;
  error?: string;
}

export async function captureFixtureScreenshots(
  options: ScreenshotOptions,
  onProgress?: (done: number, total: number) => void,
): Promise<{ results: ScreenshotResult[]; degraded: boolean }> {
  const envRenderer = process.env["EVAL_CHART_RENDERER"];
  const chartRenderer =
    options.chartRenderer ??
    (envRenderer === "svg" || envRenderer === "canvas" ? envRenderer : undefined);
  const envCapture = process.env["EVAL_CAPTURE_SCREENSHOTS"];
  const captureScreenshots =
    options.captureScreenshots ?? (envCapture === "none" ? "none" : "always");

  const probeOptions: CaptureAndProbeOptions = {
    reportUrl: options.reportUrl,
    screenshotsDir: options.screenshotsDir,
    fixtureIds: options.fixtureIds,
    waitMs: options.waitMs,
    captureScreenshots,
    chartRenderer,
    disableAnimation: options.disableAnimation ?? true,
  };

  const { results, degraded } = await captureAndProbeFixtures(probeOptions, onProgress);
  return {
    degraded,
    results: results.map((r: FixtureCaptureAndProbeResult) => ({
      fixtureId: r.fixtureId,
      screenshotPath: r.screenshotPath,
      probe: r.probe,
      error: r.error,
    })),
  };
}
