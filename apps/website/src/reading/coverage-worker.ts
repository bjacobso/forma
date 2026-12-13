/// <reference lib="webworker" />
import { analyzeCoverage } from "@forma-language/prelude-symbolic";

const ctx = self as unknown as DedicatedWorkerGlobalScope;
ctx.onmessage = async ({ data }: MessageEvent<{ source: string; thresholds: number[] }>) => {
  try {
    ctx.postMessage({ report: await analyzeCoverage(data.source, { thresholds: data.thresholds }) });
  } catch (error) {
    ctx.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
};
