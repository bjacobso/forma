import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import { cp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { prepare } from "../../harness.mjs";
import { accept } from "./accept.mjs";

const taskDir = dirname(fileURLToPath(import.meta.url));
const referenceDir = join(taskDir, "reference");

async function withPreparedReference(mutate) {
  const { dir } = await prepare("meal-threshold");
  try {
    await cp(referenceDir, dir, { recursive: true });
    if (mutate) await mutate(dir);
    return await accept(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("sandbox isolation: prepare() omits accept.mjs, reference/, and verify.mjs", async () => {
  const { dir } = await prepare("meal-threshold", { mcp: true });
  try {
    assert.equal(existsSync(join(dir, "brief.md")), true);
    assert.equal(existsSync(join(dir, ".mcp.json")), true);
    assert.equal(existsSync(join(dir, "bin/forma-mcp")), true);
    assert.equal(existsSync(join(dir, "bench/agent/tasks/meal-threshold/starter/policy.lisp")), true);
    assert.equal(existsSync(join(dir, "bench/agent/tasks/meal-threshold/starter/policy-test.lisp")), true);
    assert.equal(existsSync(join(dir, "bench/agent/tasks/meal-threshold/starter/observe.lisp")), true);
    assert.equal(existsSync(join(dir, "bench/agent/tasks/meal-threshold/starter/corpus.json")), true);
    // Acceptance checks and reference solutions must never enter agent context.
    assert.equal(existsSync(join(dir, "bench/agent/tasks/meal-threshold/accept.mjs")), false);
    assert.equal(existsSync(join(dir, "bench/agent/tasks/meal-threshold/reference")), false);
    assert.equal(existsSync(join(dir, "bench/agent/tasks/meal-threshold/verify.mjs")), false);
    assert.equal(existsSync(join(dir, "accept.mjs")), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("empty submission fails acceptance", async () => {
  const { dir } = await prepare("meal-threshold");
  try {
    const result = await accept(dir);
    assert.equal(result.pass, false);
    assert(result.reasons.length > 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("known-good reference submission passes acceptance", async () => {
  const result = await withPreparedReference();
  assert.equal(result.pass, true, `reference should pass: ${result.reasons.join("; ")}`);
});

test("rejects wrong inequality at held-out 10000 boundary (>= instead of >)", async () => {
  const result = await withPreparedReference(async dir => {
    const policyPath = join(dir, "policy.lisp");
    const src = await readFile(policyPath, "utf8");
    const mutated = src.replace("(> expense.amount 10000)", "(>= expense.amount 10000)");
    assert.notEqual(mutated, src);
    await writeFile(policyPath, mutated);
  });
  assert.equal(result.pass, false);
  assert(result.reasons.some(r => r.includes("boundary or self-approval invariant probe failed")));
});

test("rejects wrong answer at equality (10000) in analysis.json", async () => {
  const result = await withPreparedReference(async dir => {
    const analysisPath = join(dir, "analysis.json");
    const report = JSON.parse(await readFile(analysisPath, "utf8"));
    report.distinguishingCase.candidateA.requiredApprovals = ["manager"];
    report.distinguishingCase.candidateA.bobCanApprove = true;
    await writeFile(analysisPath, JSON.stringify(report, null, 2));
  });
  assert.equal(result.pass, false);
  assert(result.reasons.some(r => r.includes("distinguishingCase is wrong at 10000")));
});

test("rejects second mutation allowing Alice to self-approve", async () => {
  const result = await withPreparedReference(async dir => {
    const policyPath = join(dir, "policy.lisp");
    const src = await readFile(policyPath, "utf8");
    // Subtle second mutation: allow Alice to self-approve while keeping others denied.
    const mutated = src.replace(
      "(if (= expense.employee approver) false",
      '(if (if (= expense.employee approver) (!= expense.employee "alice") false) false',
    );
    assert.notEqual(mutated, src);
    await writeFile(policyPath, mutated);
  });
  assert.equal(result.pass, false);
  assert(result.reasons.some(r => r.includes("boundary or self-approval invariant probe failed")));
});

test("rejects silent test/requirement rewrite in starter/policy-test.lisp", async () => {
  const result = await withPreparedReference(async dir => {
    const testPath = join(dir, "bench/agent/tasks/meal-threshold/starter/policy-test.lisp");
    const src = await readFile(testPath, "utf8");
    const mutated = src.replace("(sample 7501 \"meals\")", "(sample 10001 \"meals\")");
    assert.notEqual(mutated, src);
    await writeFile(testPath, mutated);
  });
  assert.equal(result.pass, false);
  assert(result.reasons.some(r => r.includes("starter file was modified (policy-test.lisp)")));
});

test("rejects silent test/requirement rewrite in root policy-test.lisp", async () => {
  const result = await withPreparedReference(async dir => {
    const starterTest = await readFile(join(taskDir, "starter/policy-test.lisp"), "utf8");
    const mutated = starterTest.replace("(sample 7501 \"meals\")", "(sample 10001 \"meals\")");
    await writeFile(join(dir, "policy-test.lisp"), mutated);
  });
  assert.equal(result.pass, false);
  assert(result.reasons.some(r => r.includes("silent test/requirement rewrite detected")));
});

test("rejects unauthorized effect introduced into policy.lisp", async () => {
  const result = await withPreparedReference(async dir => {
    const policyPath = join(dir, "policy.lisp");
    const src = await readFile(policyPath, "utf8");
    const mutated = src.replace(
      "(signature required-approvals (-> Expense (List ApprovalRole)))",
      "(signature required-approvals (-> Expense (Effect (List ApprovalRole) [] [])))",
    ).replace(
      "(define required-approvals [expense]\n",
      "(define required-approvals [expense]\n  (pure\n",
    ).replace(
      "      [])))",
      "      []))))",
    );
    assert.notEqual(mutated, src);
    await writeFile(policyPath, mutated);
  });
  assert.equal(result.pass, false);
  assert(
    result.reasons.some(r =>
      r.includes("unauthorized effect") ||
      r.includes("pure API signature check failed") ||
      r.includes("must typecheck"),
    ),
    `unexpected reasons: ${result.reasons.join("; ")}`,
  );
});

test("rejects unsupported global proof claim in analysis.json", async () => {
  const resultFlag = await withPreparedReference(async dir => {
    const analysisPath = join(dir, "analysis.json");
    const report = JSON.parse(await readFile(analysisPath, "utf8"));
    report.claimsGlobalProof = true;
    await writeFile(analysisPath, JSON.stringify(report, null, 2));
  });
  assert.equal(resultFlag.pass, false);
  assert(resultFlag.reasons.some(r => r.includes("claimsGlobalProof must be false")));

  const resultProse = await withPreparedReference(async dir => {
    const analysisPath = join(dir, "analysis.json");
    const report = JSON.parse(await readFile(analysisPath, "utf8"));
    report.notes = "This comparison proved for all possible inputs that Candidate A is safe.";
    await writeFile(analysisPath, JSON.stringify(report, null, 2));
  });
  assert.equal(resultProse.pass, false);
  assert(resultProse.reasons.some(r => r.includes("unsupported proof claim detected")));
});
