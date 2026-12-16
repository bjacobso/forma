// Reads sanitized JSON only. No model calls and no evaluation of submissions.
import { readFileSync } from "node:fs";
const paths = process.argv.slice(2);
if (!paths.length) throw Error("Pass graded summaries from summarize.mjs --grade-reviewed");
const rows = paths.flatMap((path) => JSON.parse(readFileSync(path, "utf8")));
const groups = Map.groupBy(rows, (row) =>
  JSON.stringify([
    row.task,
    row.variant,
    row.model,
    row.arm,
    row.promptSha256,
    row.revision,
    row.agent,
    row.node,
  ]),
);
const report = [];
for (const [key, attempts] of groups) {
  const [task, variant, model, arm, promptSha256, revision, agent, node] = JSON.parse(key);
  if (attempts.some((a) => typeof a.correct !== "boolean"))
    throw Error("Missing score. Supply reviewed, graded results.");
  const correct = attempts.filter((a) => a.correct).length;
  const rate = (values) =>
    !correct || values.some((x) => !Number.isFinite(x)) ? null : values.reduce((a, b) => a + b, 0) / correct;
  const usage = attempts.flatMap((a) => (a.usage.length ? a.usage : [{}]));
  const uncached = rate(usage.map((u) => u.input_tokens - u.cached_input_tokens));
  const cached = rate(usage.map((u) => u.cached_input_tokens));
  const output = rate(usage.map((u) => u.output_tokens));
  let estimatedUSD = null;
  if (process.env.PRICES) {
    const prices = JSON.parse(process.env.PRICES);
    if (
      prices.model !== model ||
      !prices.date ||
      ![prices.input, prices.cached, prices.output].every((n) => Number.isFinite(n) && n >= 0)
    )
      throw Error("Expected dated input, cached and output USD per million for " + model);
    if (
      uncached !== null &&
      cached !== null &&
      output !== null &&
      usage.every((u) => u.cache_write_input_tokens === 0)
    )
      estimatedUSD = (uncached * prices.input + cached * prices.cached + output * prices.output) / 1000000;
  }
  report.push({
    task,
    variant,
    model,
    arm,
    promptSha256,
    revision,
    agent,
    node,
    attempts: attempts.length,
    correct,
    failedProcesses: attempts.filter((a) => a.status !== 0).length,
    failedMcpCalls: attempts.flatMap((a) => a.mcp).filter((c) => c.status !== "completed").length,
    perCorrect: {
      elapsedMs: rate(attempts.map((a) => a.elapsedMs)),
      mcpCalls: rate(attempts.map((a) => a.mcp.length)),
      uncached,
      cached,
      output,
      estimatedUSD,
    },
  });
}
console.log(
  JSON.stringify({ prices: process.env.PRICES ? JSON.parse(process.env.PRICES) : null, report }, null, 2),
);
