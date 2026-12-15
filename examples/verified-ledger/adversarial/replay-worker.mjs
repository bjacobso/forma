/**
 * Fresh-process replay worker for Card 3C adversarial tests.
 *
 * Usage:
 *   node examples/verified-ledger/adversarial/replay-worker.mjs <revisionId> <inputJson>
 *
 * Evaluates the specified input against the canonical revision using both the
 * Forma evaluator and the compiled Effect TypeScript runner in a clean process,
 * writing deterministic canonical JSON to stdout.
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { evaluateTransfer } from "../evaluator/index.mjs";
import { compileAndLoadTransfer } from "../effect/index.mjs";
import { buildRevision } from "../revisions/index.mjs";
import { canonicalJson } from "../fixtures/report/schema.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const TRANSITION_PATH = resolve(__dirname, "../transition.lisp");

const [, , revisionId, inputJson] = process.argv;
if (!revisionId || !inputJson) {
  process.stderr.write("Usage: replay-worker.mjs <revisionId> <inputJson>\n");
  process.exit(2);
}

const baseSource = readFileSync(TRANSITION_PATH, "utf8");
const revision = buildRevision(baseSource, revisionId);
const input = JSON.parse(inputJson);

const evalObs = await evaluateTransfer(revision.source, input);
const effectRunner = await compileAndLoadTransfer(revision.source);
let effectObs;
try {
  effectObs = await effectRunner.runTransfer(input);
} finally {
  effectRunner.dispose();
}

const payload = {
  revisionId: revision.id,
  sourceSha256: revision.sha256,
  evaluator: evalObs,
  effect: effectObs,
};

process.stdout.write(canonicalJson(payload));
