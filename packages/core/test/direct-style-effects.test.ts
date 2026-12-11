import { describe, expect, test } from "vitest";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { Mechanics } from "../src/index.js";

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const suiteDir = resolve(packageDir, "../../conformance/effect-typescript");

/** Typechecks a generated Effect 4 TypeScript module under the repo's strict tsconfig with zero `any` escapes. */
function assertStrictTypecheck(code: string, label: string): void {
  expect(code).not.toMatch(/\bas any\b|:\s*any\b/);
  const configPath = resolve(suiteDir, "tsconfig.json");
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, suiteDir);
  const virtualFile = resolve(suiteDir, `__virtual_direct_effects_${label}.ts`);
  const baseHost = ts.createCompilerHost(parsed.options, true);
  const host: ts.CompilerHost = {
    ...baseHost,
    fileExists: (fileName) => fileName === virtualFile || baseHost.fileExists(fileName),
    readFile: (fileName) => (fileName === virtualFile ? code : baseHost.readFile(fileName)),
    getSourceFile: (fileName, languageVersion, onError, shouldCreateNewSourceFile) =>
      fileName === virtualFile
        ? ts.createSourceFile(fileName, code, languageVersion, true)
        : baseHost.getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile),
  };
  const program = ts.createProgram([virtualFile], parsed.options, host);
  const diagnostics = ts
    .getPreEmitDiagnostics(program, program.getSourceFile(virtualFile))
    .map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
  expect(diagnostics, `Strict tsc diagnostics for ${label}:\n${code}`).toEqual([]);
}

describe("Direct-style algebraic effects (Leap 1)", () => {
  test("direct-style let, sequential calls, and pure return without do! or pure", async () => {
    const source = `
      (type User {:id String :name String :email String})
      (error NotFound {:id String})

      (service Users
        (: find (-> String (Effect User [NotFound]))))

      (service Mailer
        (: send (-> String String (Effect Unit))))

      (: checkout (-> String (Effect String [NotFound] [Users.find Mailer.send])))
      (define checkout [id]
        (let [prefix "User: "
              user (Users.find id)]
          (Mailer.send user.email "Receipt")
          (str prefix user.name)))

      (: main (Effect String [] []))
      (define main []
        (handle (checkout "u-1")
          (Users.find [uid] {:id uid :name "Ada" :email "ada@example.com"})
          (Mailer.send [to msg] nil)
          (fail NotFound [e] (str "missing:" e.id))))
    `;

    const generated = Mechanics.generateEffectProgram(source, { sourceId: "checkout.lisp" });
    expect(generated.diagnostics).toEqual([]);
    expect(generated.ok).toBe(true);
    expect(generated.code).toBeDefined();

    const code = generated.code!;
    // Pure let binding stays plain JS `const`, effectful calls use `yield*`, pure return uses `return` directly.
    expect(code).toContain('const prefix = "User: ";');
    expect(code).toContain("const user = yield* users.find(id);");
    expect(code).toContain('yield* mailer.send(user.email, "Receipt");');
    expect(code).toContain("Effect.provideService");
    expect(code).toContain("Effect.catchTag");
    assertStrictTypecheck(code, "checkout");

    const exit = await Mechanics.runEffectProgram(source, { entry: "main" });
    expect(exit).toEqual({ exit: "success", value: "User: Ada", logs: [] });
  });

  test("pure final expression in Effect operation without succeed or pure", async () => {
    const source = `
      (: greet (-> String (Effect String [] [])))
      (define greet [name]
        (let [upper-name (upcase name)]
          (str "Hello, " upper-name "!")))

      (: main (Effect String [] []))
      (define main []
        (greet "ada"))
    `;

    const generated = Mechanics.generateEffectProgram(source, { sourceId: "pure-return.lisp" });
    expect(generated.diagnostics).toEqual([]);
    expect(generated.ok).toBe(true);
    assertStrictTypecheck(generated.code!, "pure_return");

    const exit = await Mechanics.runEffectProgram(source, { entry: "main" });
    expect(exit).toEqual({ exit: "success", value: "Hello, ADA!", logs: [] });
  });

  test("direct-style if and match with effectful condition/scrutinee and lazy branch evaluation", async () => {
    const source = `
      (type User {:name String :active Bool})
      (service Store
        (: get-user (-> String (Effect (Option User))))
        (: audit (-> String (Effect Unit))))

      (: greet-if-active (-> String (Effect String [] [Store.get-user Store.audit])))
      (define greet-if-active [id]
        (match (Store.get-user id)
          (Some u)
            (if u.active
              (do
                (Store.audit u.name)
                (str "Active: " u.name))
              (str "Inactive: " u.name))
          None "Guest"))

      (layer StoreMock :provides Store
        :setup [calls (ref-make 0)]
        (define get-user [id]
          (if (= id "1")
            (Some {:name "Ada" :active true})
            (if (= id "2")
              (Some {:name "Bob" :active false})
              None)))
        (define audit [name]
          (ref-update calls (fn [n] (+ n 1)))))

      (: run-all (Effect (List String) [] []))
      (define run-all []
        (provide
          [(greet-if-active "1")
           (greet-if-active "2")
           (greet-if-active "3")]
          StoreMock))
    `;

    const generated = Mechanics.generateEffectProgram(source, { sourceId: "if-match.lisp" });
    expect(generated.diagnostics).toEqual([]);
    expect(generated.ok).toBe(true);
    assertStrictTypecheck(generated.code!, "if_match");

    const exit = await Mechanics.runEffectProgram(source, { entry: "run-all" });
    expect(exit).toEqual({
      exit: "success",
      value: ["Active: Ada", "Inactive: Bob", "Guest"],
      logs: [],
    });
  });

  test("nested effectful subexpressions evaluate left-to-right in args, arithmetic, records, and vectors", async () => {
    const source = `
      (type Pair {:first Int :second Int :sum Int})
      (service Counter
        (: next (Effect Int)))

      (: build-pair (Effect Pair [] [Counter.next]))
      (define build-pair []
        (let [a Counter.next
              b (+ Counter.next 10)]
          {:first a
           :second b
           :sum (+ Counter.next Counter.next)}))

      (layer CounterLive :provides Counter
        :setup [state (ref-make 0)]
        (define next
          (let [n (+ (ref-get state) 1)]
            (ref-set state n)
            n)))

      (: main (Effect Pair [] []))
      (define main []
        (provide build-pair CounterLive))
    `;

    const generated = Mechanics.generateEffectProgram(source, { sourceId: "nested.lisp" });
    expect(generated.diagnostics).toEqual([]);
    expect(generated.ok).toBe(true);
    assertStrictTypecheck(generated.code!, "nested");

    const exit = await Mechanics.runEffectProgram(source, { entry: "main" });
    // Counter yields 1, 2, 3, 4 in strict left-to-right order:
    // a = 1, b = 2 + 10 = 12, sum = 3 + 4 = 7
    expect(exit).toEqual({
      exit: "success",
      value: { first: 1, second: 12, sum: 7 },
      logs: [],
    });
  });

  test("nested effectful service call inside another service call argument", async () => {
    const source = `
      (type User {:email String})
      (service Users
        (: find (-> String (Effect User))))
      (service Mailer
        (: send (-> String String (Effect String))))

      (: notify (-> String (Effect String [] [Users.find Mailer.send])))
      (define notify [id]
        (Mailer.send (get (Users.find id) :email) "Welcome"))

      (: main (Effect String [] []))
      (define main []
        (handle (notify "42")
          (Users.find [uid] (resume {:email (str uid "@forma.dev")}))
          (Mailer.send [to body] (resume (str to ":" body)))))
    `;

    const generated = Mechanics.generateEffectProgram(source, { sourceId: "nested-arg.lisp" });
    expect(generated.diagnostics).toEqual([]);
    expect(generated.ok).toBe(true);
    assertStrictTypecheck(generated.code!, "nested_arg");

    const exit = await Mechanics.runEffectProgram(source, { entry: "main" });
    expect(exit).toEqual({ exit: "success", value: "42@forma.dev:Welcome", logs: [] });
  });
});

describe("Unified handle form (Leap 3)", () => {
  test("service mocking with (resume ...) and fail error recovery in one handle block", async () => {
    const source = `
      (type User {:id String :name String})
      (error NotFound {:id String})
      (error Forbidden {:reason String})

      (service Users
        (: find (-> String (Effect User [NotFound]))))

      (: load-profile (-> String (Effect String [NotFound Forbidden] [Users.find])))
      (define load-profile [id]
        (if (= id "admin")
          (fail (Forbidden {:reason "restricted"}))
          (let [u (Users.find id)]
            u.name)))

      (: test-found (Effect String [] []))
      (define test-found []
        (let [fallback "unknown"]
          (handle (load-profile "1")
            (Users.find [uid]
              (if (= uid "1")
                (resume {:id uid :name "Grace"})
                (fail (NotFound {:id uid}))))
            (fail NotFound [e] (str fallback ":" e.id))
            (fail Forbidden [e] (str "denied:" e.reason)))))

      (: test-not-found (Effect String [] []))
      (define test-not-found []
        (handle (load-profile "99")
          (Users.find [uid]
            (if (= uid "1")
              (resume {:id uid :name "Grace"})
              (fail (NotFound {:id uid}))))
          (fail NotFound [e] (str "missing:" e.id))
          (fail Forbidden [e] (str "denied:" e.reason))))

      (: test-forbidden (Effect String [] []))
      (define test-forbidden []
        (handle (load-profile "admin")
          (Users.find [uid] (resume {:id uid :name "Grace"}))
          (fail NotFound [e] (str "missing:" e.id))
          (fail Forbidden [e] (str "denied:" e.reason))))
    `;

    const generated = Mechanics.generateEffectProgram(source, { sourceId: "handle-unified.lisp" });
    expect(generated.diagnostics).toEqual([]);
    expect(generated.ok).toBe(true);
    expect(generated.code!).toContain("Effect.provideService");
    expect(generated.code!).toContain("Effect.catchTags");
    assertStrictTypecheck(generated.code!, "handle_unified");

    expect(await Mechanics.runEffectProgram(source, { entry: "test-found" })).toEqual({
      exit: "success",
      value: "Grace",
      logs: [],
    });
    expect(await Mechanics.runEffectProgram(source, { entry: "test-not-found" })).toEqual({
      exit: "success",
      value: "missing:99",
      logs: [],
    });
    expect(await Mechanics.runEffectProgram(source, { entry: "test-forbidden" })).toEqual({
      exit: "success",
      value: "denied:restricted",
      logs: [],
    });
  });

  test("partial service mocking discharges handled method when other methods are unused", async () => {
    const source = `
      (service Users
        (: find (-> String (Effect String)))
        (: delete (-> String (Effect Unit))))

      (: lookup (-> String (Effect String [] [Users.find])))
      (define lookup [id]
        (Users.find id))

      (: main (Effect String [] []))
      (define main []
        (handle (lookup "7")
          (Users.find [uid] (str "user-" uid))))
    `;

    const generated = Mechanics.generateEffectProgram(source, { sourceId: "handle-partial.lisp" });
    expect(generated.diagnostics).toEqual([]);
    expect(generated.ok).toBe(true);
    assertStrictTypecheck(generated.code!, "handle_partial");

    const exit = await Mechanics.runEffectProgram(source, { entry: "main" });
    expect(exit).toEqual({ exit: "success", value: "user-7", logs: [] });
  });

  test("direct-style and handle interoperate cleanly with legacy do!, succeed, catch, provide, and layer", async () => {
    const source = `
      (error Boom {:msg String})
      (service Clock
        (: now (Effect Int)))

      (layer ClockLive :provides Clock
        (define now (succeed 100)))

      (: legacy-op (Effect Int [Boom] [Clock.now]))
      (define legacy-op []
        (do! [t Clock.now]
          (if (< t 0)
            (fail (Boom {:msg "negative"}))
            (succeed (+ t 23)))))

      (: main (Effect Int [] []))
      (define main []
        (handle (provide legacy-op ClockLive)
          (fail Boom [e] 0)))
    `;

    const generated = Mechanics.generateEffectProgram(source, { sourceId: "interop.lisp" });
    expect(generated.diagnostics).toEqual([]);
    expect(generated.ok).toBe(true);
    assertStrictTypecheck(generated.code!, "interop");

    const exit = await Mechanics.runEffectProgram(source, { entry: "main" });
    expect(exit).toEqual({ exit: "success", value: 123, logs: [] });
  });
});

describe("Compile-time rejection of unhandled effects and errors", () => {
  test("rejects unhandled service requirement in direct-style operation", () => {
    const source = `
      (service Mailer
        (: send (-> String String (Effect Unit))))

      (: forgot-mailer (-> String (Effect String [] [])))
      (define forgot-mailer [email]
        (Mailer.send email "Hi")
        "sent")
    `;

    const result = Mechanics.elaborateEffectProgram(source, { sourceId: "unhandled-req.lisp" });
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.severity === "error" && d.message.includes("Mailer"))).toBe(true);
  });

  test("rejects unhandled error when handle mocks service but omits fail clause", () => {
    const source = `
      (error NotFound {:id String})
      (service Users
        (: find (-> String (Effect String [NotFound]))))

      (: lookup (-> String (Effect String [NotFound] [Users.find])))
      (define lookup [id]
        (Users.find id))

      (: forgot-error (Effect String [] []))
      (define forgot-error []
        (handle (lookup "1")
          (Users.find [uid] (fail (NotFound {:id uid})))))
    `;

    const result = Mechanics.elaborateEffectProgram(source, { sourceId: "unhandled-err.lisp" });
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.severity === "error" && d.message.includes("NotFound"))).toBe(true);
  });

  test("rejects partial handle that leaves a required method of the same service unhandled", () => {
    const source = `
      (service Users
        (: find (-> String (Effect String)))
        (: save (-> String (Effect Unit))))

      (: update (-> String (Effect String [] [Users.find Users.save])))
      (define update [id]
        (let [name (Users.find id)]
          (Users.save name)
          name))

      (: incomplete-handle (Effect String [] []))
      (define incomplete-handle []
        (handle (update "1")
          (Users.find [uid] uid)))
    `;

    const result = Mechanics.elaborateEffectProgram(source, { sourceId: "partial-unhandled.lisp" });
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.severity === "error" && d.message.includes("Users.save"))).toBe(true);
  });
});
