import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { tasks } from "./tasks.mjs";
import { fixtures, validateAnswer } from "./oracle.mjs";

const references = {
  ledger: {
    ts: tasks.ledger.starter.ts.replace("b+n-1", "b+n"),
    clj: tasks.ledger.starter.clj.replace("(- (+ b n) 1)", "(+ b n)"),
    lisp: tasks.ledger.starter.lisp.replace("(- (+ b n) 1)", "(+ b n)"),
    answer: { witness: [72, 17, 72, false] },
  },
  expense: {
    ts: `export function expense(n:number,c:number,v:number,self:boolean):number {
      if (self) return 9;
      if (n>250000) return 3;
      if (c!==0) return 0;
      const manager=v===0 ? n>7500 : v===1 ? n>10000 : n>=10000;
      return manager ? 1 : 0;
    }`,
    clj: `(defn expense [n c v self]
      (cond self 9 (> n 250000) 3 (not= c 0) 0
        (case v 0 (> n 7500) 1 (> n 10000) 2 (>= n 10000)) 1 :else 0))`,
    lisp: `(signature expense (-> Int Int Int Bool Int))
      (define expense [n c v self]
        (if self 9 (if (> n 250000) 3
          (if (= c 0)
            (if (if (= v 0) (> n 7500) (if (= v 1) (> n 10000) (>= n 10000))) 1 0)
            0))))`,
    answer: { counts: [3, 2, 1, 0], witness: [10000, 0] },
  },
};

for (const task of Object.keys(references)) {
  test(task + " rejects false witnesses", () => {
    assert.throws(() =>
      validateAnswer(task, {
        counts: [3, 2, 1, 0],
        witness: task === "ledger" ? [2, 3, 4, false] : [9999, 0],
      }),
    );
  });
  for (const ext of ["ts", "clj", "lisp"])
    test(task + " " + ext + " accepts reference and catches regression", (t) => {
      const dir = mkdtempSync(join(tmpdir(), "forma-controls-"));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const file = join(dir, "policy." + ext);
      const reference = references[task];
      writeFileSync(join(dir, "answer.json"), JSON.stringify(reference.answer));
      function score(source) {
        writeFileSync(file, source);
        return spawnSync(process.execPath, [join(import.meta.dirname, "score.mjs"), file], {
          encoding: "utf8",
          env: { ...process.env, TASK: task },
          timeout: 60000,
        });
      }
      const good = score(reference[ext]);
      assert.equal(good.status, 0, good.stderr);
      const count = fixtures(task).length + 2;
      assert.ok(good.stdout.includes(count + "/" + count));
      const bad = score(task === "ledger" ? tasks.ledger.starter[ext] : reference[ext].replace(">=", ">"));
      assert.equal(bad.status, 1);
      assert.match(bad.stdout, /expected:/, bad.stderr);
    });
}

test("offline reports charge failed attempts to successes and separate revisions", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "forma-report-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "trials.json");
  const attempt = {
    revision: "first",
    task: "approval",
    variant: "guided",
    arm: "forma-mcp",
    model: "test",
    status: 0,
    elapsedMs: 100,
    correct: true,
    mcp: [{ status: "completed" }],
    usage: [{ input_tokens: 50, cached_input_tokens: 30, output_tokens: 10, cache_write_input_tokens: 0 }],
  };
  writeFileSync(
    file,
    JSON.stringify([
      attempt,
      { ...attempt, correct: false },
      { ...attempt, revision: "second", correct: false },
    ]),
  );
  const result = spawnSync(process.execPath, [join(import.meta.dirname, "report.mjs"), file], {
    encoding: "utf8",
    env: {
      ...process.env,
      PRICES: JSON.stringify({ model: "test", date: "2026-12-15", input: 1, cached: 0, output: 2 }),
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const [first, second] = JSON.parse(result.stdout).report;
  assert.equal(first.correct, 1);
  assert.deepEqual(first.perCorrect, {
    elapsedMs: 200,
    mcpCalls: 2,
    uncached: 40,
    cached: 60,
    output: 20,
    estimatedUSD: 0.00008,
  });
  assert.equal(second.perCorrect.elapsedMs, null);
  assert.equal(second.perCorrect.estimatedUSD, null);
});
