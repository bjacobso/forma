import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 30_000 });

const cli = resolve(import.meta.dirname, "../dist/cli.mjs");
const dirs: string[] = [];

function workspace(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "forma-test-"));
  dirs.push(dir);
  for (const [name, source] of Object.entries(files)) {
    mkdirSync(resolve(dir, name, ".."), { recursive: true });
    const imports = '(import "forma:test" [test is is=])\n';
    writeFileSync(join(dir, name), imports + source);
  }
  return dir;
}
const run = (cwd: string, ...args: string[]) => spawnSync(process.execPath, [cli, "test", ...args], { cwd, encoding: "utf8", timeout: 30_000 });
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

it("checks and evaluates a file graph using the bundled kernel", () => {
  const entry = resolve(import.meta.dirname, "../../../conformance/modules/bundled/main.lisp");
  const invoke = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  const checked = invoke("check", entry);
  expect(checked.status, checked.stdout + checked.stderr).toBe(0);
  const evaluated = invoke("run", entry);
  expect(evaluated.status, evaluated.stdout + evaluated.stderr).toBe(0);
  expect(evaluated.stdout.trim()).toBe("true");
});

it("runs independent tests, reports assertion values and locations, and filters", () => {
  const dir = workspace({ "suite-test.lisp": '(test "bad" (is= (+ 1 1) 3))\n(test "good" (is true))' });
  const result = run(dir, "--json");
  expect(result.status).toBe(1);
  expect(result.stderr).toBe("");
  const data = JSON.parse(result.stdout);
  expect(data.results.map((r: { name: string; status: string }) => [r.name, r.status])).toEqual([["bad", "failed"], ["good", "passed"]]);
  expect(data.results[0].diagnostics[0]).toMatchObject({ message: expect.stringContaining("expected 3, actual 2"), span: { startLine: 2, startColumn: 13 } });
  expect(run(dir, "--filter", "good")).toMatchObject({ status: 0, stdout: expect.stringContaining("PASS good") });
  expect(run(dir).stdout).toContain("FAIL bad");
});

it("checks all bodies before running, continues after a broken file and a loop", () => {
  const dir = workspace({
    "a-test.lisp": '(test "bad type" (+ 1 "no"))',
    "b-test.lisp": '(: loop (-> Int Int))\n(define loop [n] (loop n))\n(test "loop" (loop 0))\n(test "later" (is= [1 2] [1 2]))',
  });
  const result = run(dir, "--json");
  expect(result.status).toBe(1);
  const data = JSON.parse(result.stdout);
  expect(data.files[0].status).toBe("failed");
  expect(data.files[0].diagnostics.length).toBeGreaterThan(0);
  expect(data.results.map((r: { status: string }) => r.status)).toEqual(["failed", "passed"]);
  expect(JSON.stringify(data)).toMatch(/step.limit/i);
  expect(JSON.stringify(data)).not.toMatch(/__forma_|\bt\d+\b/);
}, 30_000);

it("discovers only test paths, deduplicates, accepts explicit files and rejects bad flags", () => {
  const dir = workspace({ "test/nested/cases.lisp": '(test "nested" (is true))', "ordinary.lisp": '(test "explicit" (is true))', "node_modules/ignored-test.lisp": 'broken' });
  expect(JSON.parse(run(dir, ".", "test", "--json").stdout).results.map((r: { name: string }) => r.name)).toEqual(["nested"]);
  expect(run(dir, "ordinary.lisp")).toMatchObject({ status: 0, stdout: expect.stringContaining("PASS explicit") });
  expect(run(dir, "--filter").status).toBe(64);
  expect(run(dir, "--unknown").status).toBe(64);
});

it("runs the checked-in assertion conformance suite", () => {
  const root = resolve(import.meta.dirname, "../../../");
  const result = run(root, "conformance/tests", "--json");
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout).results).toHaveLength(3);
});

it("keeps imported tests dormant and stops only the failing test at its first assertion", () => {
  const dir = workspace({
    "library.lisp": '(export answer)\n(define answer 42)\n(test "dormant" (is false))',
    "suite-test.lisp": '(import "./library.lisp" [answer])\n(test "sequence"\n  (is= answer 42)\n  (is= answer 0)\n  (is= answer 1))\n(test "after" (is= answer 42))',
  });
  const result = run(dir, "--json");
  expect(result.status).toBe(1);
  const data = JSON.parse(result.stdout);
  expect(data.results.map((r: { name: string; status: string }) => [r.name, r.status])).toEqual([["sequence", "failed"], ["after", "passed"]]);
  expect(data.results[0].diagnostics[0]).toMatchObject({ message: "expected 0, actual 42", span: { startLine: 5, startColumn: 3 } });
});

function createCompliancePreludePackage(pkgDir: string, name = "@acme/compliance") {
  mkdirSync(join(pkgDir, "prelude"), { recursive: true });
  mkdirSync(join(pkgDir, "dist"), { recursive: true });
  writeFileSync(
    join(pkgDir, "prelude/types.lisp"),
    '(type PolicyIR {:kind String :name Symbol :state Keyword :form Keyword :priority Int})\n',
  );
  writeFileSync(
    join(pkgDir, "prelude/forms.lisp"),
    `(form (policy name state form priority)
  "Assign a compliance form to a state with priority 1..10."
  :types {:name (Declares PolicyDecl)
          :state (Union :CA :NY :TX)
          :form (Union :i9 :w4 :de4)
          :priority Int}
  :examples ["(policy ca-i9 :CA :i9 1)"]
  :rejects [["(policy bad-prio :CA :i9 0)" "acme/invalid-priority"]]
  :ir PolicyIR
  :check (fn [{:keys [priority]}]
           (if (< priority 1)
             [(diag/error :slot :priority :code "acme/invalid-priority" :message "Priority must be at least 1")]
             (if (> priority 10)
               [(diag/error :slot :priority :code "acme/invalid-priority" :message "Priority must be at most 10")]
               [])))
  {:kind "Policy" :name name :state state :form form :priority priority})
`,
  );
  writeFileSync(
    join(pkgDir, "prelude/diagnostics.json"),
    JSON.stringify([
      {
        code: "acme/invalid-priority",
        summary: "Policy priority must be between 1 and 10.",
        explanation: "Use an integer priority from 1 (highest) to 10 (lowest).",
        stability: "stable",
      },
    ]),
  );
  writeFileSync(
    join(pkgDir, "package.json"),
    JSON.stringify(
      {
        name,
        version: "0.1.0",
        forma: {
          name,
          prelude: ["prelude/types.lisp", "prelude/forms.lisp"],
          diagnostics: "prelude/diagnostics.json",
          preludeBundle: "dist/prelude-bundle.json.gz",
          exports: {},
        },
      },
      null,
      2,
    ),
  );
  const bundled = spawnSync(
    process.execPath,
    [cli, "bundle-prelude", "--dir", pkgDir, "--format", "json.gz", "--unified", "--out", join(pkgDir, "dist/prelude-bundle.json.gz")],
    { cwd: pkgDir, encoding: "utf8", timeout: 30_000 },
  );
  expect(bundled.status, bundled.stdout + bundled.stderr).toBe(0);
}

it("runs unified prelude check + literate test/*.md with single .json.gz snapshot hydration", () => {
  const pkgDir = mkdtempSync(join(tmpdir(), "forma-prelude-pkg-"));
  dirs.push(pkgDir);
  createCompliancePreludePackage(pkgDir);
  mkdirSync(join(pkgDir, "test"), { recursive: true });
  writeFileSync(
    join(pkgDir, "test/policies.md"),
    `# Policy tests

\`\`\`forma
(import "forma:test" [test test-rejects test-ir is is= is-not= is-subset])

(test "assertions work"
  (is= (+ 2 2) 4)
  (is-not= 1 2)
  (is-subset {:kind "Policy" :state :CA :priority 1} {:kind "Policy" :state :CA}))

(test "second test reuses hydrated snapshot"
  (is (!= :CA :NY)))

(test-rejects "rejects zero priority"
  "(policy bad :CA :i9 0)"
  :code "acme/invalid-priority"
  :message "at least 1")

(test-ir "emits Policy IR"
  "(policy ca-de4 :CA :de4 2)"
  [decls]
  (is= (count decls) 1)
  (is-subset (first decls) {:kind "Policy" :state "CA" :form "de4"}))
\`\`\`
`,
  );

  const jsonRun = run(pkgDir, "--json");
  expect(jsonRun.status, jsonRun.stdout + jsonRun.stderr).toBe(0);
  const data = JSON.parse(jsonRun.stdout);
  expect(data.ok).toBe(true);
  expect(data.preludeCheck).toMatchObject({ ok: true, forms: 1, examples: 1, rejects: 1 });
  expect(data.prelude).toEqual({ count: 2, hydrated: true, hydrationCount: 1 });
  expect(data.results.map((r: { name: string; status: string }) => [r.name, r.status])).toEqual([
    ["assertions work", "passed"],
    ["second test reuses hydrated snapshot", "passed"],
    ["rejects zero priority", "passed"],
    ["emits Policy IR", "passed"],
  ]);

  const humanRun = run(pkgDir);
  expect(humanRun.status).toBe(0);
  expect(humanRun.stdout).toContain("PASS prelude check (1 forms, 1 examples, 1 rejects)");
  expect(humanRun.stdout).toContain("PASS emits Policy IR");

  const skippedRun = run(pkgDir, "--no-prelude-check", "--json");
  expect(skippedRun.status).toBe(0);
  expect(JSON.parse(skippedRun.stdout).preludeCheck).toBeUndefined();
}, 30_000);

it("auto-discovers node_modules Forma preludes in a zero-JS consumer package", () => {
  const consumerDir = mkdtempSync(join(tmpdir(), "harbor-forma-"));
  dirs.push(consumerDir);
  const depDir = join(consumerDir, "node_modules/@acme/compliance");
  createCompliancePreludePackage(depDir, "@acme/compliance");

  writeFileSync(
    join(consumerDir, "package.json"),
    JSON.stringify(
      {
        name: "harbor-forma",
        private: true,
        dependencies: { "@acme/compliance": "^0.1.0" },
      },
      null,
      2,
    ),
  );
  mkdirSync(join(consumerDir, "test"), { recursive: true });
  writeFileSync(
    join(consumerDir, "test/harbor-test.lisp"),
    `(import "forma:test" [test test-rejects test-ir is= is-subset])

(test-ir "harbor CA policy"
  "(policy harbor-ca :CA :i9 1)"
  [decls]
  (is= (count decls) 1)
  (is-subset (first decls) {:kind "Policy" :state "CA"}))

(test-rejects "harbor rejects priority 99"
  "(policy bad :CA :i9 99)"
  "acme/invalid-priority")
`,
  );

  const jsonRun = run(consumerDir, "--json");
  expect(jsonRun.status, jsonRun.stdout + jsonRun.stderr).toBe(0);
  const data = JSON.parse(jsonRun.stdout);
  expect(data.ok).toBe(true);
  expect(data.preludeCheck).toBeUndefined();
  expect(data.prelude).toEqual({ count: 2, hydrated: true, hydrationCount: 1 });
  expect(data.results).toHaveLength(2);

  const filtered = run(consumerDir, "--filter", "rejects", "--json");
  expect(filtered.status).toBe(0);
  expect(JSON.parse(filtered.stdout).results.map((r: { name: string }) => r.name)).toEqual([
    "harbor rejects priority 99",
  ]);

  // Also works with explicit forma.extends and --package override
  writeFileSync(
    join(consumerDir, "package.json"),
    JSON.stringify(
      {
        name: "harbor-forma",
        private: true,
        forma: { name: "harbor-forma", extends: "@acme/compliance", exports: {} },
      },
      null,
      2,
    ),
  );
  expect(run(consumerDir, "--json").status).toBe(0);
  expect(run(consumerDir, "--package", "@acme/compliance", "--json").status).toBe(0);
}, 30_000);

it("remaps literate Markdown line numbers for failing test-rejects, test-ir, is-not=, and is-subset", () => {
  const pkgDir = mkdtempSync(join(tmpdir(), "forma-md-remap-"));
  dirs.push(pkgDir);
  createCompliancePreludePackage(pkgDir);
  mkdirSync(join(pkgDir, "test"), { recursive: true });
  // Line 1: # Failing literate tests
  // Line 2: (blank)
  // Line 3: ```forma
  // Line 4: (import ...)
  // Line 5: (blank)
  // Line 6: (test-rejects "unexpected pass" ...)
  // Line 7: (test-rejects "wrong code" ...)
  // Line 8: (test-ir "bad subset" ...
  // Line 9:   (is-subset ...))
  // Line 10: (test "is-not= fails" (is-not= 5 5))
  writeFileSync(
    join(pkgDir, "test/failing.md"),
    [
      "# Failing literate tests",
      "",
      "```forma",
      '(import "forma:test" [test test-rejects test-ir is-not= is-subset])',
      "",
      '(test-rejects "unexpected pass" "(policy ok :CA :i9 1)" :code "acme/invalid-priority")',
      '(test-rejects "wrong code" "(policy bad :CA :i9 0)" :code "acme/other-code")',
      '(test-ir "bad subset" "(policy ok :CA :i9 1)" [decls]',
      '  (is-subset (first decls) {:kind "Policy" :state "NY"}))',
      '(test "is-not= fails" (is-not= 5 5))',
      "```",
      "",
    ].join("\n"),
  );

  const res = run(pkgDir, "--no-prelude-check", "--json");
  expect(res.status).toBe(1);
  const data = JSON.parse(res.stdout);
  expect(data.results.map((r: { name: string; status: string }) => [r.name, r.status])).toEqual([
    ["unexpected pass", "failed"],
    ["wrong code", "failed"],
    ["bad subset", "failed"],
    ["is-not= fails", "failed"],
  ]);
  expect(data.results[0].diagnostics[0]).toMatchObject({
    code: "test/expected-rejection",
    span: { startLine: 6 },
  });
  expect(data.results[1].diagnostics[0]).toMatchObject({
    code: "test/wrong-rejection-code",
    message: expect.stringContaining("acme/invalid-priority"),
    span: { startLine: 7 },
  });
  expect(data.results[2].diagnostics[0]).toMatchObject({
    message: expect.stringContaining("expected subset"),
    span: { startLine: 9 },
  });
  expect(data.results[3].diagnostics[0]).toMatchObject({
    message: expect.stringContaining("expected value not equal to 5"),
    span: { startLine: 10 },
  });
}, 30_000);

it("isolates multiple independent packages regardless of CLI argument order and catches broken preludes", () => {
  const root = mkdtempSync(join(tmpdir(), "forma-multi-pkg-"));
  dirs.push(root);

  const makePkg = (pkgName: string, formName: string, brokenExample = false) => {
    const dir = join(root, pkgName);
    mkdirSync(join(dir, "test"), { recursive: true });
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: pkgName, version: "0.1.0", forma: { name: pkgName, prelude: "prelude.lisp", exports: {} } }),
    );
    writeFileSync(
      join(dir, "prelude.lisp"),
      `(type ItemIR {:kind String :label Symbol :value Int})
(form (${formName} label value)
  "A domain item."
  :types {:label (Declares ItemDecl) :value Int}
  :examples ["(${formName} ok ${brokenExample ? '"bad"' : "1"})"]
  :ir ItemIR
  {:kind "${formName}" :label label :value value})
`,
    );
    writeFileSync(
      join(dir, "test/suite-test.lisp"),
      `(import "forma:test" [test-ir is= is-subset])
(test-ir "${pkgName} emits IR"
  "(${formName} sample 7)"
  [decls]
  (is= (count decls) 1)
  (is-subset (first decls) {:kind "${formName}" :value 7}))
`,
    );
    return dir;
  };

  makePkg("alpha", "alpha-item");
  makePkg("beta", "beta-item");

  expect(run(root, "alpha", "--json").status).toBe(0);
  expect(run(root, "beta", "--json").status).toBe(0);

  const ab = run(root, "alpha", "beta", "--json");
  expect(ab.status, ab.stdout + ab.stderr).toBe(0);
  const abData = JSON.parse(ab.stdout);
  expect(abData.ok).toBe(true);
  expect(abData.preludeCheck.ok).toBe(true);
  expect(abData.preludeChecks).toHaveLength(2);
  expect(abData.results.map((r: { name: string }) => r.name)).toEqual(["alpha emits IR", "beta emits IR"]);

  const ba = run(root, "beta", "alpha", "--json");
  expect(ba.status, ba.stdout + ba.stderr).toBe(0);
  const baData = JSON.parse(ba.stdout);
  expect(baData.ok).toBe(true);
  expect(baData.results.map((r: { name: string }) => r.name)).toEqual(["alpha emits IR", "beta emits IR"]);

  // Now introduce a genuine prelude validation error in beta:
  // BOTH `alpha beta` and `beta alpha` MUST fail (never silently pass).
  makePkg("beta", "beta-item", true);
  expect(run(root, "beta", "--json").status).toBe(1);

  const abBroken = run(root, "alpha", "beta", "--json");
  expect(abBroken.status).toBe(1);
  expect(JSON.parse(abBroken.stdout).preludeCheck.ok).toBe(false);

  const baBroken = run(root, "beta", "alpha", "--json");
  expect(baBroken.status).toBe(1);
  expect(JSON.parse(baBroken.stdout).preludeCheck.ok).toBe(false);
}, 30_000);

it("qualifies prelude source IDs by package name so dependencies with identical filenames do not collide", () => {
  const consumerDir = mkdtempSync(join(tmpdir(), "forma-collision-"));
  dirs.push(consumerDir);

  const makeDep = (depName: string, formName: string) => {
    const dir = join(consumerDir, "node_modules", depName);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: depName, version: "0.1.0", forma: { name: depName, prelude: "prelude.lisp", exports: {} } }),
    );
    writeFileSync(
      join(dir, "prelude.lisp"),
      `(type ${formName}IR {:kind String :label Symbol})
(form (${formName} label)
  "Form from ${depName}."
  :types {:label (Declares ${formName}Decl)}
  :examples ["(${formName} sample)"]
  :ir ${formName}IR
  {:kind "${formName}" :label label})
`,
    );
  };

  makeDep("alpha-pkg", "alpha-form");
  makeDep("beta-pkg", "beta-form");

  mkdirSync(join(consumerDir, "test"), { recursive: true });
  writeFileSync(
    join(consumerDir, "test/combined-test.lisp"),
    `(import "forma:test" [test-ir is= is-subset])
(test-ir "alpha-form works"
  "(alpha-form a1)"
  [decls]
  (is= (count decls) 1)
  (is-subset (first decls) {:kind "alpha-form"}))
(test-ir "beta-form works"
  "(beta-form b1)"
  [decls]
  (is= (count decls) 1)
  (is-subset (first decls) {:kind "beta-form"}))
`,
  );

  for (const order of [
    ["alpha-pkg", "beta-pkg"],
    ["beta-pkg", "alpha-pkg"],
  ]) {
    writeFileSync(
      join(consumerDir, "package.json"),
      JSON.stringify({
        name: "combo-consumer",
        private: true,
        forma: { name: "combo-consumer", extends: order, exports: {} },
      }),
    );
    const res = run(consumerDir, "--json");
    expect(res.status, `order ${order.join(",")}: ${res.stdout}${res.stderr}`).toBe(0);
    const data = JSON.parse(res.stdout);
    expect(data.results.map((r: { name: string; status: string }) => [r.name, r.status])).toEqual([
      ["alpha-form works", "passed"],
      ["beta-form works", "passed"],
    ]);
  }
}, 30_000);

it("runs Effect program tests with handle mocks, is/is=/is-fail, filtering, and JSON output", () => {
  const dir = mkdtempSync(join(tmpdir(), "forma-effect-test-"));
  dirs.push(dir);
  writeFileSync(
    join(dir, "app.lisp"),
    `(export User NotFound Users greet)
(type User {:id String :name String})
(error NotFound {:id String})
(service Users (: find (-> String (Effect User [NotFound]))))

(: greet (-> String (Effect String [NotFound] [Users.find])))
(define greet [id]
  (let [u (Users.find id)]
    (str "Hi, " u.name)))

(test "dormant imported effect test"
  (is false))
`,
  );
  writeFileSync(
    join(dir, "app-test.lisp"),
    `(import "forma:test" [test is is= is-fail])
(import "./app.lisp" [User NotFound Users greet])

(test "greets mocked user"
  (let [msg (handle (greet "1")
              (Users.find [uid] {:id uid :name "Ada"}))]
    (is= msg "Hi, Ada")))

(test "asserts declared failure"
  (let [err (is-fail NotFound
              (handle (greet "99")
                (Users.find [uid] (fail (NotFound {:id uid})))))]
    (is= err.id "99")))

(test "failing assertion reports location"
  (let [msg (handle (greet "1")
              (Users.find [uid] {:id uid :name "Ada"}))]
    (is= msg "Wrong")))
`,
  );

  const full = run(dir, "--json");
  expect(full.status).toBe(1);
  const data = JSON.parse(full.stdout);
  expect(data.files).toEqual([expect.objectContaining({ status: "passed" })]);
  expect(data.results.map((r: { name: string; status: string }) => [r.name, r.status])).toEqual([
    ["greets mocked user", "passed"],
    ["asserts declared failure", "passed"],
    ["failing assertion reports location", "failed"],
  ]);
  expect(data.results[2].diagnostics[0]).toMatchObject({
    code: "test/assertion",
    message: "expected Wrong, actual Hi, Ada",
    span: { startLine: 18, startColumn: 5 },
  });

  const filtered = run(dir, "--filter", "greets", "--json");
  expect(filtered.status, filtered.stdout + filtered.stderr).toBe(0);
  expect(JSON.parse(filtered.stdout).results.map((r: { name: string }) => r.name)).toEqual(["greets mocked user"]);
});

it("rejects Effect test with unsupplied service requirement before running any test", () => {
  const dir = mkdtempSync(join(tmpdir(), "forma-effect-req-"));
  dirs.push(dir);
  writeFileSync(
    join(dir, "missing-test.lisp"),
    `(import "forma:test" [test is=])
(service Mailer (: send (-> String String (Effect Unit))))
(: notify (-> String (Effect Unit [] [Mailer.send])))
(define notify [to] (Mailer.send to "hi"))

(test "first test would pass"
  (is= 1 1))

(test "unsupplied mailer"
  (notify "ada@example.com"))
`,
  );

  const res = run(dir, "--json");
  expect(res.status).toBe(1);
  const data = JSON.parse(res.stdout);
  expect(data.results).toEqual([]);
  expect(data.files[0].status).toBe("failed");
  expect(data.files[0].diagnostics).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        code: "test/requirement",
        message: expect.stringContaining("Mailer.send"),
        span: expect.objectContaining({ startLine: 10 }),
      }),
    ]),
  );
});

it("runs the checked-in handbook reminder conformance fixture", () => {
  const root = resolve(import.meta.dirname, "../../../");
  const res = run(root, "conformance/effect-tests/handbook-reminder", "--json");
  expect(res.status, res.stdout + res.stderr).toBe(0);
  const data = JSON.parse(res.stdout);
  expect(data.ok).toBe(true);
  expect(data.results).toHaveLength(5);
  expect(data.results.every((r: { status: string }) => r.status === "passed")).toBe(true);
});

it("round-trips Effect service-call journals through host forma-journal/v1 parser", async () => {
  const { Mechanics } = await import("@forma-language/core");
  const { parseJournalJsonl, serializeJournalJsonl } = await import("../src/journal.js");
  const source = `
(error MailError {:reason String})
(service Mailer (: send (-> String (Effect Unit [MailError]))))
(: main (Effect Unit [MailError]))
(define main
  (handle (step :notify (Mailer.send "ada@example.com"))
    (Mailer.send [_] (fail (MailError {:reason "offline"})))))
`;
  const exit = await Mechanics.runEffectProgram(source, { entry: "main", journal: { mode: "record" } });
  expect(exit.exit).toBe("failure");
  if (exit.exit !== "failure") return;
  expect(exit.journal).toBeDefined();
  const jsonl = Mechanics.serializeEffectJournalJsonl(exit.journal!);
  const hostParsed = parseJournalJsonl(jsonl);
  expect(hostParsed.header.format).toBe("forma-journal/v1");
  expect(hostParsed.header.mode).toBe("effect-service");
  expect(hostParsed.entries).toHaveLength(1);
  expect(hostParsed.entries[0]).toMatchObject({
    effect: "Mailer",
    name: "send",
    step: { name: "notify", occurrence: 0 },
    outcome: { ok: false, error: { tag: "MailError" } },
  });
  expect(parseJournalJsonl(serializeJournalJsonl(hostParsed))).toEqual(hostParsed);
});
