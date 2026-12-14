/// <reference lib="webworker" />
import { analyzeCoverage, synthesizeDecision } from "@forma-language/prelude-symbolic";

const ctx = self as unknown as DedicatedWorkerGlobalScope;
ctx.onmessage = async ({ data }: MessageEvent<{ source: string; thresholds: number[]; synthesis?: boolean }>) => {
  try {
    ctx.postMessage({ report: data.synthesis ? await synthesizeDecision(data.source, data.thresholds)
      : await analyzeCoverage(data.source, { thresholds: data.thresholds }) });
  } catch (error) {
    ctx.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
};
