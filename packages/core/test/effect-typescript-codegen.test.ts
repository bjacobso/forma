import { describe, expect, test } from "vitest";
import { Effect } from "effect";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { Mechanics, Reader } from "../src/index.js";
import type { JsonValue } from "../src/artifact/artifact.js";

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fixtureDir = resolve(packageDir, "../../conformance/operational-effects");
const source = readFileSync(resolve(fixtureDir, "program.lisp"), "utf8");

function generatedCode(): string {
  const forms = Effect.runSync(Reader.parseManyToSExpr(source));
  const declarations = Mechanics.mechanicsPackageableDeclarations(forms, "effects/conformance");
  if (!declarations.ok) throw new Error(JSON.stringify(declarations.diagnostics));
  return Mechanics.generateMechanicsEffectTypeScriptModule(declarations.declarations).code;
}

function checkGeneratedTypes(code: string): void {
  const configPath = resolve(packageDir, "tsconfig.json");
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, packageDir);
  const virtualPath = resolve(packageDir, "test/__generated_effect__.ts");
  const host = ts.createCompilerHost(parsed.options);
  const originalGetSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreateNewSourceFile) =>
    fileName === virtualPath
      ? ts.createSourceFile(fileName, code, languageVersion, true)
      : originalGetSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
  const program = ts.createProgram([virtualPath], { ...parsed.options, noEmit: true }, host);
  const diagnostics = ts.getPreEmitDiagnostics(program);
  expect(diagnostics.map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"))).toEqual([]);
}

describe("Effect TypeScript projection", () => {
  test("if-let short-circuits dependent options and keeps the fallback outside their scope", async () => {
    const program = `
(: nextValue (-> Int (Option Int)))
(define nextValue [n] (if (= n 0) None (Some (+ n 2))))
(: pick (-> Int (Option Int) Int))
(define pick [x input]
  (if-let [x input y (nextValue x) z (Some (+ y 3))] z x))
(: skip (-> (Option Int) Int))
(define skip [input]
  (if-let [x input y (Some (+ 9007199254740991 1))] (+ x y) 17))
(: present (Option (Nullable String)))
(define present (Some nil))
(: wire (Option String))
(define wire (if-let [value present encoded (canonical-json value)] (Some encoded) None))
(: flags Bool)
(define flags (if-let [x (Some false) y (Some 0)] (or x (> y 0)) true))
(: answers (List Int))
(define answers [(pick 9 None) (pick 9 (Some 0)) (pick 9 (Some 3)) (skip None)
                 (if-let [n (Some 1) m (Some (+ n 1))] m (+ 9007199254740991 1))])`;
    const generated = Mechanics.generateEffectProgram(program);
    expect(generated.diagnostics).toEqual([]);
    const code = generated.code!;
    checkGeneratedTypes(code);
    expect(code.match(/\bnextValue\(/g)).toHaveLength(1);
    const js = ts.transpileModule(code, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const exports: Record<string, unknown> = {};
    new Function("require", "exports", js)(createRequire(import.meta.url), exports);
    expect(exports["present"]).toMatchObject({_tag:"Some", value:null});
    expect(exports["wire"]).toMatchObject({_tag:"Some", value:"null"});
    expect(await Mechanics.runEffectProgram(program, {entry:"wire"})).toMatchObject({exit:"success",value:{_tag:"Some",value:"null"}});
    for (const [entry, value] of Object.entries({answers:[9, 9, 8, 17, 2], flags:false})) {
      expect(exports[entry]).toEqual(value);
      expect(await Mechanics.runEffectProgram(program, {entry})).toMatchObject({exit:"success", value});
    }
  }, 20_000);

  test("Effect record bindings evaluate once and retain match fallthrough", async () => {
    const program = `
(type Receipt (Tagged (Reply {:x Int :y Int}) (Failed {:message String})))
(: pair (-> Int {:x Int :y Int}))
(define pair [n] {:x n :y 3})
(: score (-> (Option Receipt) Int))
(define score [receipt]
  (match receipt
    (Some (Reply {:keys [x y]}))
      (let [{:x a :y b :as row} (pair x)
            {:keys [x]} row]
        (+ (- a b) (- x y)))
    _ 0))
(: answer (List Int))
(define answer [(score (Some (Reply {:x 7 :y 3}))) (score (Some (Failed {:message "error"}))) (score None)])`;
    const generated = Mechanics.generateEffectProgram(program);
    expect(generated.diagnostics).toEqual([]);
    const code = generated.code!;
    checkGeneratedTypes(code);
    expect(code.match(/\bpair\(/g)).toHaveLength(1);
    const js = ts.transpileModule(code, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const exports: Record<string, unknown> = {};
    new Function("require", "exports", js)(createRequire(import.meta.url), exports);
    expect(exports["answer"]).toEqual([8, 0, 0]);
    expect(await Mechanics.runEffectProgram(program, {entry:"answer"})).toMatchObject({exit:"success", value:[8, 0, 0]});
  }, 20_000);

  test("kernel threads preserve scope, order and single evaluation in Effect bodies", async () => {
    const program = `
(type Data {:x Int :y Int})
(type Row {:data Data})
(: seed (-> Int Row))
(define seed [n] {:data {:x n :y 0}})
(: score (-> Row Int))
(define score [r] (- r.data.x r.data.y))
(: run (-> Int Int))
(define run [n]
  (let [offset (-> n (- 2))
        delta (-> (seed n) (assoc-in [:data :y] offset) score)]
    (->> [0 1 2 3]
         (filter (fn [n] (> n 1)))
         (map (fn [x] (- x delta)))
         (reduce (fn [acc x] (+ (* acc 10) x)) (-> n)))))
(: answer Int)
(define answer (run 7))`;
    const generated = Mechanics.generateEffectProgram(program);
    expect(generated.diagnostics).toEqual([]);
    const code = generated.code!;
    checkGeneratedTypes(code);
    expect(code.match(/\bseed\(/g)).toHaveLength(1);
    const js = ts.transpileModule(code, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const exports: Record<string, unknown> = {};
    new Function("require", "exports", js)(createRequire(import.meta.url), exports);
    expect(exports["answer"]).toBe(701);
    expect(await Mechanics.runEffectProgram(program, {entry:"answer"})).toMatchObject({exit:"success", value:701});
  }, 20_000);

  test("assoc-in preserves optional nulls, tagged options and computed map leaves", async () => {
    const program = `
(type Data {:note (Optional (Nullable String)) :active Bool :choice (Option Bool)})
(type Task {:data Data :index (Map String Int)})
(type State {:task Task :stable String})
(: base (-> State State))
(define base [s] s)
(: change (-> State String State))
(define change [s k]
  (assoc-in (base s) [:task :data :note] (Some nil)
                     [:task :data :active] false
                     [:task :data :choice] (Some false)
                     [:task :index k] 4
                     [:task :index k] 0))
(: initial State)
(define initial {:stable "keep" :task {:data {:active true :choice None} :index {"prior" 2}}})
(: changed State)
(define changed (change initial "next"))
(: cleared State)
(define cleared (assoc-in changed [:task :data :note] None))
(: wire (Option String))
(define wire (match changed.task.data.note (Some value) (canonical-json value) None None))`;
    const generated = Mechanics.generateEffectProgram(program);
    expect(generated.diagnostics).toEqual([]);
    const code = generated.code!;
    checkGeneratedTypes(code);
    expect(code.match(/\bbase\(/g)).toHaveLength(1);
    const js = ts.transpileModule(code, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const exports: Record<string, unknown> = {};
    new Function("require", "exports", js)(createRequire(import.meta.url), exports);
    const changed = { stable:"keep", task:{ data:{note:null, active:false, choice:{_tag:"Some",value:false}}, index:{prior:2,next:0} } };
    expect(exports["changed"]).toMatchObject(changed);
    expect(exports["initial"]).toMatchObject({task:{data:{active:true,choice:{_tag:"None"}},index:{prior:2}}});
    expect(exports["initial"]).not.toHaveProperty("task.index.next");
    expect(exports["cleared"]).not.toHaveProperty("task.data.note");
    expect(exports["wire"]).toMatchObject({_tag:"Some",value:"null"});
    expect(await Mechanics.runEffectProgram(program, {entry:"wire"})).toMatchObject({exit:"success",value:{_tag:"Some",value:"null"}});
    expect(await Mechanics.runEffectProgram(program, {entry:"changed"})).toMatchObject({exit:"success",value:changed});
  }, 20_000);

  test("multi-field assoc checks each update and evaluates the base once", async () => {
    const program = `
(: sumFive (-> Int Int Int Int Int Int))
(define sumFive [a b c d e] (+ a b c d e))
(: shadowed Int)
(define shadowed (let [assoc sumFive] (assoc 1 2 3 4 5)))
(type Row {:id Int :keep String :flag (Optional Bool)})
(: base (-> Row Row))
(define base [row] row)
(: revise (-> Row Row))
(define revise [row] (: (assoc (base row) :id 2 :flag (Some false) :id 0) Row))
(: changed Row)
(define changed (revise {:id 1 :keep "same"}))
(: cleared Row)
(define cleared (assoc changed :flag None :keep "new"))`;
    const result = Mechanics.generateEffectProgram(program);
    expect(result.diagnostics).toEqual([]);
    const code = result.code!;
    checkGeneratedTypes(code);
    expect(code.match(/\bbase\(/g)).toHaveLength(1);
    const js = ts.transpileModule(code, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const exports: Record<string, unknown> = {};
    new Function("require", "exports", js)(createRequire(import.meta.url), exports);
    for (const [entry, value] of Object.entries({
      shadowed: 15,
      changed: {id: 0, keep: "same", flag: false}, cleared: {id: 0, keep: "new"},
    })) {
      expect(exports[entry]).toStrictEqual(value);
      expect(await Mechanics.runEffectProgram(program, {entry})).toMatchObject({exit:"success", value});
    }
  }, 20_000);

  test("checks the domain-modeling guide's constructor joins and optional field copy", () => {
    const guide = readFileSync(resolve(packageDir, "../../docs/domain-modeling.md"), "utf8").split("## 7 Evolving the model")[0]!;
    const blocks = [...guide.matchAll(/```lisp\n([\s\S]*?)```/g)].map(match => match[1]!);
    const forms = Effect.runSync(Reader.parseManyToSExpr(blocks.join("\n")));
    const examples = forms.filter(form => {
      if (form._tag !== "List" || form.items[0]?._tag !== "Sym") return false;
      if (form.items[0].name === "type") return true;
      return [":", "define"].includes(form.items[0].name) && form.items[1]?._tag === "Sym" &&
        ["events-for", "copy-note"].includes(form.items[1].name);
    });
    expect(examples.filter(form => form._tag === "List" && form.items[0]?._tag === "Sym" && form.items[0].name === "define")).toHaveLength(2);
    const result = Mechanics.mechanicsPackageableDeclarations(examples, "docs/domain-modeling.md");
    expect(result.ok ? [] : result.diagnostics).toEqual([]);
    if (!result.ok) return;
    const checked = Mechanics.checkMechanicsProgram(result.declarations);
    expect(checked.diagnostics).toEqual([]);
    checkGeneratedTypes(Mechanics.generateMechanicsEffectTypeScriptModule(result.declarations, { check: checked.check }).code);
  }, 20_000);

  test("detached updates keep a function's Option result under a plain optional key", () => {
    const forms = Effect.runSync(Reader.parseManyToSExpr(`
      (type Row {:note (Optional String)})
      (: reload (-> (Option String) (Option String)))
      (define reload [value] value)
      (: resume (-> Row Row Row))
      (define resume [row next] (assoc row :note (reload next.note)))
    `));
    const result = Mechanics.mechanicsPackageableDeclarations(forms, "resume.lisp");
    if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
    checkGeneratedTypes(Mechanics.generateMechanicsEffectTypeScriptModule(result.declarations).code);
  }, 20_000);

  test("compiles and runs the shared operational effect fixture", async () => {
    const code = generatedCode();
    checkGeneratedTypes(code);
    expect(code).not.toContain("undefined as never");

    const js = ts.transpileModule(code, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const exports: Record<string, unknown> = {};
    const require = createRequire(import.meta.url);
    new Function("require", "exports", js)(require, exports);
    const alwaysFail = exports["alwaysFail"] as (message: string) => Effect.Effect<never, { _tag: "ConsoleUnavailable"; message: string }>;
    const recover = exports["recover"] as (message: string) => Effect.Effect<unknown>;
    const log = exports["log"] as (message: string) => Effect.Effect<unknown, unknown, unknown>;
    const Console = exports["Console"] as never;
    expect(await Effect.runPromise(Effect.catchTag(alwaysFail("offline"), "ConsoleUnavailable", (error) => Effect.succeed(error.message)))).toBe("offline");
    expect(await Effect.runPromise(recover("offline"))).toBeUndefined();
    const messages: string[] = [];
    expect(await Effect.runPromise(Effect.provideService(log("hello"), Console, {
      print: (message: string) => Effect.sync(() => { messages.push(message); }),
    }))).toBeUndefined();
    expect(messages).toEqual(["hello"]);
  },20_000);

  test("lowers nested sequencing and branches from the shared body IR", async () => {
    const forms = Effect.runSync(Reader.parseManyToSExpr(source));
    const declarations = Mechanics.mechanicsPackageableDeclarations(forms, "effects/conformance");
    if (!declarations.ok) throw new Error(JSON.stringify(declarations.diagnostics));
    const effect = declarations.declarations.find((declaration) => declaration.summary.name === "recover");
    if (!effect) throw new Error("missing recover operation");
    const literal = (value: JsonValue): JsonValue => ({ kind: "Literal", value });
    const succeed = (value: JsonValue): JsonValue => ({ kind: "Succeed", value });
    const payload: JsonValue = {
      kind: "EffectDef",
      name: "choose",
      params: [{ name: "enabled", type: { kind: "Primitive", name: "Bool" } }],
      effect: { kind: "Effect", success: { kind: "Union", variants: [
        { kind: "Primitive", name: "String" },
        { kind: "Literal", values: [null] },
      ] }, errors: [], requirements: [] },
      body: {
        kind: "Do",
        bindings: [
          { name: "_", value: succeed(literal("first")) },
          { name: "_", value: succeed(literal("second")) },
        ],
        forms: [succeed(literal("ignored")), {
          kind: "Let",
          bindings: [{ name: "answer", value: {
            kind: "If",
            condition: { kind: "Var", name: "enabled" },
            then: { kind: "Cond", clauses: [
              { condition: literal(false), body: succeed(literal("wrong")) },
              { condition: literal(true), body: succeed(literal("second clause")) },
            ] },
            else: succeed(literal("no")),
          } }],
          body: succeed({ kind: "Var", name: "answer" }),
        }],
      },
    };
    const code = Mechanics.generateMechanicsEffectTypeScriptModule([
      { ...effect, payload },
    ]).code;
    checkGeneratedTypes(code);
    const js = ts.transpileModule(code, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const exports: Record<string, unknown> = {};
    new Function("require", "exports", js)(createRequire(import.meta.url), exports);
    const choose = exports["choose"] as (enabled: boolean) => Effect.Effect<string>;
    expect(await Effect.runPromise(choose(true))).toBe("second clause");
    expect(await Effect.runPromise(choose(false))).toBe("no");
  });

  test("keeps shadowed bindings distinct within one generated block", async () => {
    const program = `
      (service Counter
        (: next (Effect Int [] [])))
      (: shadow (Effect Int [] [Counter]))
      (define shadow (do! [x Counter.next]
                (do (do! [x Counter.next y (succeed (+ x 100))] (log y))
                    (do! [x Counter.next y (succeed (* x 10))] (log y))
                    (succeed x))))`;
    const result = Mechanics.generateEffectProgram(program);
    expect(result.diagnostics).toEqual([]);
    const code = result.code ?? "";
    checkGeneratedTypes(code);
    const js = ts.transpileModule(code, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const exports: Record<string, unknown> = {};
    new Function("require", "exports", js)(createRequire(import.meta.url), exports);
    const shadow = exports["shadow"] as Effect.Effect<number, never, never>;
    const Counter = exports["Counter"] as never;
    let next = 0;
    const counted = Effect.provideService(shadow, Counter, { next: Effect.sync(() => ++next) });
    // The final x is the first binding, not either shadowing one.
    expect(await Effect.runPromise(counted)).toBe(1);
    expect(next).toBe(3);
  });

  test("includes? matches separately allocated tagged records by value", async () => {
    const program = `
(type Value (Tagged (Text {:text String}) (Empty {})))
(: member (-> (List Value) Value Bool))
(define member [items value] (includes? items value))
(: example (List Bool))
(define example (let [xs [(Text {:text "remote"})]]
  [(member xs (Text {:text "remote"})) (member xs (Text {:text "other"}))
   (member [] (Empty {})) (includes? "remote" "mot")]))`;
    const expected = [true, false, false, true];
    expect(await Mechanics.runEffectProgram(program, { entry: "example" })).toMatchObject({ exit: "success", value: expected });
    const result = Mechanics.generateEffectProgram(program);
    expect(result.diagnostics).toEqual([]);
    const code = result.code ?? "";
    checkGeneratedTypes(code);
    const js = ts.transpileModule(code, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const exports: Record<string, unknown> = {};
    new Function("require", "exports", js)(createRequire(import.meta.url), exports);
    expect(exports["example"], code).toEqual(expected);
  });

  test("checks powers and base-ten logarithms in interpreted and emitted programs", async () => {
    const program = `
(: example (List String))
(define example [
  (to-string (get-or-else (finite-log10 100.0) -1.0))
  (to-string (is-none (finite-log10 0.0)))
  (to-string (is-none (finite-log10 -1.0)))
  (to-string (get-or-else (finite-power 2.0 -2.0) 0.0))
  (to-string (is-none (finite-power -2.0 0.5)))
  (to-string (is-none (finite-power 10.0 400.0)))])`;
    const expected = ["2", "true", "true", "0.25", "true", "true"];
    expect(await Mechanics.runEffectProgram(program, { entry: "example" })).toMatchObject({ exit: "success", value: expected });
    const result = Mechanics.generateEffectProgram(program);
    expect(result.diagnostics).toEqual([]);
    const code = result.code ?? "";
    checkGeneratedTypes(code);
    const js = ts.transpileModule(code, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const exports: Record<string, unknown> = {};
    new Function("require", "exports", js)(createRequire(import.meta.url), exports);
    expect(exports["example"]).toEqual(expected);
  });

  test("hashes UTF-8 text in the interpreter and strict standalone output on demand", async () => {
    const program = `
(: digest (-> String String))
(define digest [text] (sha256-hex text))
(: example (List String))
(define example (map (fn [text] (digest text)) ["" "Ada" "Adá 🌐" "漢字"]))`;
    const expected = ["", "Ada", "Adá 🌐", "漢字"].map(text => createHash("sha256").update(text).digest("hex"));
    expect(await Mechanics.runEffectProgram(program, { entry: "example" })).toMatchObject({ exit: "success", value: expected });
    const result = Mechanics.generateEffectProgram(program);
    expect(result.diagnostics).toEqual([]);
    const code = result.code ?? "";
    checkGeneratedTypes(code);
    const js = ts.transpileModule(code, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const exports: Record<string, unknown> = {};
    new Function("require", "exports", js)(createRequire(import.meta.url), exports);
    expect(exports["example"]).toEqual(expected);
    expect(generatedCode()).not.toContain("@noble/hashes");
    expect(Mechanics.generateEffectProgram("(: bad String) (define bad (sha256-hex 1))").diagnostics.length).toBeGreaterThan(0);
  });

  test("checks presence across locally inferred Option branches with distinct payload tags", async () => {
    const program = `
(type Change (Tagged (Reset {}) (SetValue {:value String})))
(: present (-> String (List Bool)))
(define present [s]
  (let [change (cond (= s "none") None (= s "reset") (Some (Change.Reset {}))
                     :else (Some (Change.SetValue {:value s})))]
    [(is-none change) (is-some change)]))
(: example (List (List Bool)))
(define example (map (fn [s] (present s)) ["none" "reset" "x"]))`;
    const result = Mechanics.generateEffectProgram(program);
    expect(result.diagnostics).toEqual([]);
    checkGeneratedTypes(result.code ?? "");
    const interpreted = await Mechanics.runEffectProgram(program, { entry: "example" });
    expect(interpreted.exit === "success" && interpreted.value).toStrictEqual([[true, false], [false, true], [false, true]]);
  });

  test("contextualizes optional literal branches in record spreads", async () => {
    const program = `
(type Render {:mode (Optional (Union "native" "overlay"))})
(: render (-> String Render))
(define render [mode]
  {:mode (cond (= mode "native") (Some "native") (= mode "overlay") (Some "overlay") :else None)})
(: example (List Render))
(define example (map (fn [s] (render s)) ["native" "" "overlay"]))`;
    const result = Mechanics.generateEffectProgram(program);
    expect(result.diagnostics).toEqual([]);
    checkGeneratedTypes(result.code ?? "");
    const interpreted = await Mechanics.runEffectProgram(program, { entry: "example" });
    expect(interpreted.exit === "success" && interpreted.value).toStrictEqual([{ mode: "native" }, {}, { mode: "overlay" }]);
  });

  test("copies wide optional records without an exponential union of spreads", async () => {
    const keys = Array.from({ length: 24 }, (_, i) => "f" + i);
    const program = `
(type Wide {${keys.map(k => ":" + k + " (Optional Int)").join(" ")}})
(: copyWide (-> Wide Wide))
(define copyWide [row] {${keys.map(k => ":" + k + " row." + k).join(" ")}})
(: example Wide)
(define example (copyWide {:f0 0 :f23 7}))`;
    const result = Mechanics.generateEffectProgram(program);
    expect(result.diagnostics).toEqual([]);
    const code = result.code ?? "";
    checkGeneratedTypes(code);
    const js = ts.transpileModule(code, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const exports: Record<string, unknown> = {};
    new Function("require", "exports", js)(createRequire(import.meta.url), exports);
    expect(exports["example"]).toStrictEqual({ f0: 0, f23: 7 });
    const interpreted = await Mechanics.runEffectProgram(program, { entry: "example" });
    expect(interpreted.exit === "success" && interpreted.value).toStrictEqual(exports["example"]);
  });

  test("preserves nested optional records returned through match arms", async () => {
    const program = `
(type Row {:page (Optional Int) :active (Optional Bool)})
(type Envelope {:row (Optional Row)})
(: copyRow (-> Envelope Envelope))
(define copyRow [a]
  {:row (match a.row None None (Some r) (Some {:page r.page :active r.active}))})
(: updateRow (-> Envelope Envelope))
(define updateRow [a]
  (assoc a :row (match a.row None None (Some r) (Some {:page r.page :active r.active}))))
(: choose (-> Bool Row Envelope))
(define choose [flag r]
  {:row (if flag {:page r.page} {:active r.active})})
(: example (List Envelope))
(define example [(copyRow {}) (copyRow {:row {}}) (updateRow {:row {:page 0 :active false}})
                 (choose true {:page 0}) (choose false {:active false})])`;
    const expected = [{}, { row: {} }, { row: { page: 0, active: false } }, { row: { page: 0 } }, { row: { active: false } }];
    const interpreted = await Mechanics.runEffectProgram(program, { entry: "example" });
    expect(interpreted).toMatchObject({ exit: "success", value: expected });
    const result = Mechanics.generateEffectProgram(program);
    expect(result.diagnostics).toEqual([]);
    const code = result.code ?? "";
    checkGeneratedTypes(code);
    const js = ts.transpileModule(code, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const exports: Record<string, unknown> = {};
    new Function("require", "exports", js)(createRequire(import.meta.url), exports);
    expect(exports["example"]).toStrictEqual(expected);
  });

  test("lowers lexical fields inside an ascribed optional record", async () => {
    const program = `
(type Row {:page (Optional Int) :active (Optional Bool)})
(: copyRow (-> Row Row))
(define copyRow [a]
  (let [row (: {:page a.page :active a.active} Row)] row))
(: example (List Row))
(define example [(copyRow {}) (copyRow {:page 0 :active false})])`;
    const expected = [{}, { page: 0, active: false }];
    const interpreted = await Mechanics.runEffectProgram(program, { entry: "example" });
    expect(interpreted, JSON.stringify(interpreted)).toMatchObject({ exit: "success" });
    if (interpreted.exit === "success") expect(interpreted.value).toStrictEqual(expected);
    const result = Mechanics.generateEffectProgram(program);
    expect(result.diagnostics).toEqual([]);
    const code = result.code ?? "";
    checkGeneratedTypes(code);
    const js = ts.transpileModule(code, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const exports: Record<string, unknown> = {};
    new Function("require", "exports", js)(createRequire(import.meta.url), exports);
    expect(exports["example"]).toStrictEqual(expected);
  });

  test("projects record expressions into tagged payloads without leaking the source tag", async () => {
    const program = `
(type Input (Tagged (Source {:id String :active (Optional Bool)})))
(type Output (Tagged (Destination {:id String :active (Optional Bool)})))
(: forward (-> Input Output))
(define forward [input] (match input (Source row) (Output.Destination row)))
(: example (List Output))
(define example [(forward (Input.Source {:id "a"}))
                 (forward (Input.Source {:id "b" :active false}))])`;
    const expected = [{ _tag: "Destination", id: "a" }, { _tag: "Destination", id: "b", active: false }];
    const interpreted = await Mechanics.runEffectProgram(program, { entry: "example" });
    expect(interpreted, JSON.stringify(interpreted)).toMatchObject({ exit: "success" });
    if (interpreted.exit === "success") expect(interpreted.value).toStrictEqual(expected);
    const result = Mechanics.generateEffectProgram(program);
    expect(result.diagnostics).toEqual([]);
    const code = result.code ?? "";
    checkGeneratedTypes(code);
    const js = ts.transpileModule(code, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const exports: Record<string, unknown> = {};
    new Function("require", "exports", js)(createRequire(import.meta.url), exports);
    expect(exports["example"]).toStrictEqual(expected);
  });

  test("keeps regex misses, invalid inputs and Unicode mode distinct in both runtimes", async () => {
    const program = `
(: example (List (Option Bool)))
(define example [(regex-test "^.$" "u" "🎨") (regex-test "^.$" "" "🎨")
                 (regex-test "[" "" "x") (regex-test "a" "ii" "a")
                 (regex-test "abc" "gi" "ABC") (regex-test "abc" "gi" "ABC")])`;
    const yes = { _tag: "Some", value: true };
    const expected = [yes, { _tag: "Some", value: false }, { _tag: "None" }, { _tag: "None" }, yes, yes];
    expect(await Mechanics.runEffectProgram(program, { entry: "example" })).toMatchObject({ exit: "success", value: expected });
    const result = Mechanics.generateEffectProgram(program);
    expect(result.diagnostics).toEqual([]);
    const code = result.code ?? "";
    checkGeneratedTypes(code);
    const js = ts.transpileModule(code, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const exports: Record<string, unknown> = {};
    new Function("require", "exports", js)(createRequire(import.meta.url), exports);
    expect(exports["example"]).toMatchObject(expected);
    expect(Mechanics.generateEffectProgram('(: bad Bool) (define bad (regex-test "." "" 1))').diagnostics.length).toBeGreaterThan(0);
  });

  test("scans whole matches including zero-width tokens in interpreter and emitted code", async () => {
    const program = `
(: example (List (Option (List String))))
(define example [(regex-scan "(ab)+" "" "ab ababab") (regex-scan "x" "g" "ab")
                 (regex-scan "(?=.)" "u" "🎨a") (regex-scan "[" "" "x") (regex-scan "a" "gg" "a")])`;
    const expected = [{ _tag: "Some", value: ["ab", "ababab"] }, { _tag: "Some", value: [] },
      { _tag: "Some", value: ["", ""] }, { _tag: "None" }, { _tag: "None" }];
    expect(await Mechanics.runEffectProgram(program, { entry: "example" })).toMatchObject({ exit: "success", value: expected });
    const result = Mechanics.generateEffectProgram(program);
    expect(result.diagnostics).toEqual([]);
    const code = result.code ?? "";
    checkGeneratedTypes(code);
    const js = ts.transpileModule(code, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const exports: Record<string, unknown> = {};
    new Function("require", "exports", js)(createRequire(import.meta.url), exports);
    expect(exports["example"]).toMatchObject(expected);
  });

  test("extracts language and region without guessing missing subtags", async () => {
    const program = `
(: example (List (Option String)))
(define example [(locale-language "zh-Hant-TW") (locale-region "zh-Hant-TW")
                 (locale-language "iw-IL") (locale-region "en") (locale-language "en_US")
                 (locale-region "es-419")])`;
    const expected = ["zh", "TW", "he", undefined, undefined, "419"].map(value =>
      value === undefined ? { _tag: "None" } : { _tag: "Some", value });
    expect(await Mechanics.runEffectProgram(program, { entry: "example" })).toMatchObject({ exit: "success", value: expected });
    const result = Mechanics.generateEffectProgram(program);
    expect(result.diagnostics).toEqual([]);
    const code = result.code ?? "";
    checkGeneratedTypes(code);
    const js = ts.transpileModule(code, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const exports: Record<string, unknown> = {};
    new Function("require", "exports", js)(createRequire(import.meta.url), exports);
    expect(exports["example"]).toMatchObject(expected);
  });

  test("canonical-json preserves wire data in the interpreter and strict standalone output", async () => {
    const program = `
(type Row {:z Bool :a (List Int) :note (Optional String)})
(: encodeRow (-> Row (Option String)))
(define encodeRow [row] (canonical-json row))
(: example (Option String))
(define example (encodeRow {:z false :a [2 0]}))`;
    const expected = { _tag: "Some", value: '{"a":[2,0],"z":false}' };
    expect(await Mechanics.runEffectProgram(program, { entry: "example" })).toMatchObject({ exit: "success", value: expected });
    const result = Mechanics.generateEffectProgram(program);
    expect(result.diagnostics).toEqual([]);
    const code = result.code ?? "";
    checkGeneratedTypes(code);
    const js = ts.transpileModule(code, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const exports: Record<string, unknown> = {};
    new Function("require", "exports", js)(createRequire(import.meta.url), exports);
    expect(exports["example"]).toMatchObject(expected);
    const encode = exports["encodeRow"] as (v: unknown) => unknown;
    expect(encode({ z: false, a: [2, 0] })).toMatchObject(expected);
    expect(encode({ "2": null, "10": { z: true, a: -0 } })).toMatchObject({
      _tag: "Some", value: '{"10":{"a":0,"z":true},"2":null}',
    });
    const nested = (depth: number) => JSON.parse("[".repeat(depth) + "0" + "]".repeat(depth));
    expect(encode(nested(512))).toMatchObject({ _tag: "Some" });
    expect(encode(nested(513))).toMatchObject({ _tag: "None" });
    expect(encode({ _tag: "Some", value: false })).toMatchObject({
      _tag: "Some", value: '{"_tag":"Some","value":false}',
    });
    let invoked = false;
    const cycle: unknown[] = [];
    cycle.push(cycle);
    for (const invalid of [cycle, [Infinity], { n: NaN }, undefined, [undefined], new Array(1), new Date(),
      { get a() { invoked = true; return 0; } }, { toJSON() { invoked = true; return 0; } }])
      expect(encode(invalid)).toMatchObject({ _tag: "None" });
    expect(invoked).toBe(false);
  });

  test("folds JSON into recursive values in the interpreter and strict output", async () => {
    const program = `
(type Value (Tagged (NullValue {}) (Text {:text String}) (Numeric {:n Float}) (Flag {:flag Bool}) (Items {:items (List Value)}) (Fields {:fields (Map String Value)})))
(: parseValue (-> String (Option Value)))
(define parseValue [s] (fold-json s (Value.NullValue {}) (fn [t] (Value.Text {:text t})) (fn [n] (Value.Numeric {:n n})) (fn [b] (Value.Flag {:flag b})) (fn [xs] (Value.Items {:items xs})) (fn [m] (Value.Fields {:fields m}))))

(: example (Option Value))
(define example (parseValue (str "{" (json-quote "a") ":[0,null,false," (json-quote (replace-first (slice-text "abb" 1 3) "b" "x")) "]}")))`;
    const expected = { _tag: "Some", value: { _tag: "Fields", fields: { a: { _tag: "Items", items: [
      { _tag: "Numeric", n: 0 }, { _tag: "NullValue" }, { _tag: "Flag", flag: false }, { _tag: "Text", text: "xb" },
    ] } } } };
    expect(await Mechanics.runEffectProgram(program, { entry: "example" })).toMatchObject({ exit: "success", value: expected });
    const result = Mechanics.generateEffectProgram(program);
    expect(result.diagnostics).toEqual([]);
    const code = result.code ?? "";
    checkGeneratedTypes(code);
    const js = ts.transpileModule(code, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const exports: Record<string, unknown> = {};
    new Function("require", "exports", js)(createRequire(import.meta.url), exports);
    expect(exports["example"]).toMatchObject(expected);
    const parse = exports["parseValue"] as (s: string) => unknown;
    for (const invalid of ["", "{", "1e999", "[".repeat(513) + "0" + "]".repeat(513)])
      expect(parse(invalid)).toMatchObject({ _tag: "None" });
    expect(parse("null")).toMatchObject({ _tag: "Some", value: { _tag: "NullValue" } });
  }, 20_000);

  test("encodes a single URI component in the interpreter and strict output", async () => {
    const program = `(: component (-> String String))
(define component [s] (get-or-else (encode-uri-component s) "invalid"))
(: example String)
(define example (component "a/b?% 🌐"))`;
    const expected = "a%2Fb%3F%25%20%F0%9F%8C%90";
    expect(await Mechanics.runEffectProgram(program, { entry: "example" })).toMatchObject({ exit: "success", value: expected });
    const result = Mechanics.generateEffectProgram(program);
    expect(result.diagnostics).toEqual([]);
    const code = result.code ?? "";
    checkGeneratedTypes(code);
    const js = ts.transpileModule(code, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const exports: Record<string, unknown> = {};
    new Function("require", "exports", js)(createRequire(import.meta.url), exports);
    const component = exports["component"] as (s: string) => string;
    expect(component("a/b?% 🌐")).toBe(expected);
    expect(component("")).toBe("");
    expect(component("\ud800")).toBe("invalid");
  }, 20_000);

  test("rejects a body node without a translation", () => {
    const forms = Effect.runSync(Reader.parseManyToSExpr(source));
    const declarations = Mechanics.mechanicsPackageableDeclarations(forms, "effects/conformance");
    if (!declarations.ok) throw new Error(JSON.stringify(declarations.diagnostics));
    const effect = declarations.declarations.find((declaration) => declaration.summary.name === "recover");
    if (!effect) throw new Error("missing recover operation");
    expect(() => Mechanics.generateMechanicsEffectTypeScriptModule([
      { ...effect, payload: { ...effect.payload as Record<string, unknown>, body: { kind: "Teleport" } } },
    ])).toThrow("unsupported effect body kind Teleport");
  });
});
