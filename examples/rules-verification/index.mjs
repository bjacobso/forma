import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { rulesPrelude } from "./prelude.mjs";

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

export const intactAccountMarkdown = readFileSync(
  new URL("./account.md", import.meta.url),
  "utf8",
);

/**
 * Remove the single `(null? job.custom_attributes.site_type)` clause from
 * `incomplete-metadata-signoff`, leaving only `(= job.custom_attributes.permit_verified false)`.
 */
export function removeNullSiteClause(markdownSource) {
  const target = [
    "  :when (or (null? job.custom_attributes.site_type)",
    "            (= job.custom_attributes.permit_verified false))",
  ].join("\n");
  const replacement = "  :when (= job.custom_attributes.permit_verified false)";
  if (!markdownSource.includes(target)) {
    throw new Error("Expected clause to remove was not found in account.md");
  }
  return markdownSource.replace(target, replacement);
}

export async function verifyRulesAccount(markdownSource, sourceId = "account.md") {
  const backend = smtBackend(createFiniteDomainSolverAdapter());
  return verifyWithBackends(markdownSource, [backend], {
    sourceId,
    preludes: [rulesPrelude],
  });
}

export async function runRulesVerificationDemo() {
  const intactReport = await verifyRulesAccount(intactAccountMarkdown, "account.md");
  const mutatedMarkdown = removeNullSiteClause(intactAccountMarkdown);
  const mutatedReport = await verifyRulesAccount(mutatedMarkdown, "account.md");
  return { intactReport, mutatedReport, mutatedMarkdown };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const { intactReport, mutatedReport } = await runRulesVerificationDemo();
  console.log("=== Intact account ===");
  for (const ev of intactReport.evidence) {
    console.log(`  [${ev.verdict}] ${ev.name} (line ${ev.span.startLine})`);
  }
  console.log("=== After removing (null? job.custom_attributes.site_type) clause ===");
  for (const ev of mutatedReport.evidence) {
    console.log(`  [${ev.verdict}] ${ev.name} (line ${ev.span.startLine})`);
    if (ev.answer.status === "counterexample") {
      console.log("    witness:", JSON.stringify(ev.answer.witness.assignments));
    }
  }
}
