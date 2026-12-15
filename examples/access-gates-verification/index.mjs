import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { accessGatesPrelude } from "./prelude.mjs";

async function loadVerification() {
  try {
    return await import("@forma-language/forma/verification");
  } catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
    return await import(
      new URL("../../packages/forma/dist/verification.mjs", import.meta.url)
    );
  }
}

const { createFiniteDomainSolverAdapter, smtBackend, verifyWithBackends } =
  await loadVerification();

export const gatesMarkdown = readFileSync(
  new URL("./gates.md", import.meta.url),
  "utf8",
);

export const numericBudgetMarkdown = [
  "# Rollout Risk Budget",
  "",
  "```forma",
  "(check-gate rollout-risk-within-cap",
  '  :description "Squared risk score stays within budget cap for scores in [0, 5]."',
  "  :vars {:risk_score Int}",
  "  :when (and (>= risk_score 0) (<= risk_score 5))",
  "  :holds (<= (* risk_score risk_score) 25))",
  "```",
  "",
].join("\n");

export async function runAccessGatesVerificationDemo() {
  const defaultBackend = smtBackend(createFiniteDomainSolverAdapter());
  const boundedBackend = smtBackend(
    createFiniteDomainSolverAdapter({ intBounds: { min: 0, max: 5 } }),
  );

  const gatesReport = await verifyWithBackends(gatesMarkdown, [defaultBackend], {
    sourceId: "gates.md",
    preludes: [accessGatesPrelude],
  });

  const unboundedBudgetReport = await verifyWithBackends(
    numericBudgetMarkdown,
    [defaultBackend],
    {
      sourceId: "budget.md",
      preludes: [accessGatesPrelude],
    },
  );

  const boundedBudgetReport = await verifyWithBackends(
    numericBudgetMarkdown,
    [boundedBackend],
    {
      sourceId: "budget.md",
      preludes: [accessGatesPrelude],
    },
  );

  return { gatesReport, unboundedBudgetReport, boundedBudgetReport };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const { gatesReport, unboundedBudgetReport, boundedBudgetReport } =
    await runAccessGatesVerificationDemo();
  console.log("=== Deployment Access Gates (:three-valued) ===");
  for (const ev of gatesReport.evidence) {
    const extra = ev.vacuous ? " [vacuous]" : "";
    console.log(`  [${ev.verdict}]${extra} ${ev.name} (line ${ev.span.startLine})`);
    if (ev.answer.status === "counterexample") {
      console.log("    witness:", JSON.stringify(ev.answer.witness.assignments));
    }
  }
  console.log("=== Numeric Rollout Budget ===");
  console.log(
    `  unbounded adapter: [${unboundedBudgetReport.evidence[0]?.verdict}]`,
  );
  console.log(
    `  bounded [0, 5] adapter: [${boundedBudgetReport.evidence[0]?.verdict}] (${boundedBudgetReport.evidence[0]?.bounds.length} bound(s))`,
  );
}
