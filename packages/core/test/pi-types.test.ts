import { describe, expect, test } from "vitest";
import { Effect } from "effect";
import ts from "typescript";
import { resolve } from "node:path";
import { Builtins, Evaluator, Reader, Type, VM } from "../src/index.js";
import { Env } from "../src/Env.js";
import { buildVMGlobals } from "../src/evaluator/vm-bridge.js";
import { typeSyntaxErrors } from "../src/surface/type-syntax.js";
import { generateEffectProgram } from "../src/mechanics/elaborate.js";
import { runEffectProgram } from "../src/mechanics/effect-runner.js";

const builtins = Builtins.defaultBuiltins;
const prelude = Evaluator.makePreludeLayer(builtins);

async function typecheck(source: string) {
  const res = await Effect.runPromise(Type.inferSource(source));
  return { type: Type.showType(res.type), diagnostics: res.diagnostics };
}

async function typecheckFails(source: string): Promise<{ message: string; code?: string }> {
  try {
    const res = await Effect.runPromise(Type.inferSource(source));
    const err = res.diagnostics.find((d) => d.severity === "error");
    if (err) return { message: err.message, ...(err.code ? { code: err.code } : {}) };
    throw new Error(`Expected typecheck failure, but succeeded with type ${Type.showType(res.type)}`);
  } catch (e: unknown) {
    const err = e as { message?: string; details?: { code?: string }; cause?: { details?: { code?: string }; message?: string } };
    const code = err.details?.code ?? err.cause?.details?.code;
    return { message: err.message ?? String(e), ...(code ? { code } : {}) };
  }
}

async function evalTree(source: string) {
  return (
    await Effect.runPromise(
      Effect.provide(Evaluator.evaluate(source, { builtins, stepLimit: 100_000 }), prelude),
    )
  ).value;
}

function evalVM(source: string) {
  const expanded = Evaluator.expandKernelExprsSync(
    Reader.toSExprMany(Reader.parse(source).redTree),
    { builtins },
  ).expanded;
  const env = Env.empty();
  const compiled = VM.compileProgram(expanded, { builtins, env, normalized: true });
  const result = Effect.runSync(
    VM.runChunkWithStats(compiled.chunk, {
      builtins: compiled.builtinRegistry.toArray(builtins),
      builtinLookup: compiled.builtinRegistry.toMap(builtins),
      globals: buildVMGlobals(compiled.globals, env),
      strictGlobals: true,
      globalNames: Array.from({ length: compiled.globals.count }, (_, i) =>
        compiled.globals.nameAt(i),
      ),
      stepLimit: 100_000,
    }),
  );
  return result.value;
}

function parseSingleType(source: string) {
  const exprs = Reader.toSExprMany(Reader.parse(source).redTree);
  return exprs[0]!;
}

function typecheckGeneratedTs(code: string): readonly string[] {
  const file = resolve(import.meta.dirname, "generated-pi-effect.ts");
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    skipLibCheck: true,
    noEmit: true,
  };
  const host = ts.createCompilerHost(options);
  const originalGetSourceFile = host.getSourceFile;
  const originalFileExists = host.fileExists;
  host.fileExists = (name) => name === file || originalFileExists(name);
  host.getSourceFile = (name, languageVersionOrOptions, onError, shouldCreateNewSourceFile) =>
    name === file
      ? ts.createSourceFile(name, code, ts.ScriptTarget.ESNext)
      : originalGetSourceFile(name, languageVersionOrOptions, onError, shouldCreateNewSourceFile);
  return ts
    .getPreEmitDiagnostics(ts.createProgram([file], options, host))
    .map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
}

const ORDER_PI_PROGRAM = `
(type (Order s)
  (Tagged
    (Draft     {:id String :total Int}                 :returns (Order :draft))
    (Paid      {:id String :total Int :receipt String} :returns (Order :paid))
    (Cancelled {:id String}                            :returns (Order :cancelled))
    (Shipped   {:id String :tracking String}           :returns (Order :shipped))))

(: transition (-> (Order :draft) [action (Union :pay :cancel)]
  (match action
    :pay (Order :paid)
    :cancel (Order :cancelled))))
(define transition [order action]
  (match action
    :pay (match order (Draft {:id id :total total}) (Paid {:id id :total total :receipt "rcpt"}))
    :cancel (match order (Draft {:id id}) (Cancelled {:id id}))))

(: ship (-> (Order :paid) (Order :shipped)))
(define ship [order]
  (match order
    (Paid {:id id}) (Shipped {:id id :tracking (str "TRK-" id)})))
`;

describe("Lightweight Pi types — surface syntax validation", () => {
  test("accepts valid dependent binders and exhaustive type-level match", () => {
    expect(
      typeSyntaxErrors(
        parseSingleType(
          `(-> [fmt (Union :json :csv)] String (match fmt :json Json :csv (List (List String))))`,
        ),
      ),
    ).toEqual([]);

    expect(
      typeSyntaxErrors(
        parseSingleType(
          `(-> (Order :draft) [action (Union :pay :cancel)] (Effect (match action :pay (Order :paid) :cancel (Order :cancelled)) [Err] [Svc]))`,
        ),
      ),
    ).toEqual([]);
  });

  test("rejects uppercase dependent binders, unknown match params, and non-exhaustive match", () => {
    expect(
      typeSyntaxErrors(parseSingleType(`(-> [Fmt (Union :a :b)] String)`)),
    ).toContain("Dependent parameter binder must be [name Type] with a lowercase parameter name");

    expect(
      typeSyntaxErrors(parseSingleType(`(-> [fmt (Union :json :csv)] (match other :json Int :csv String))`)),
    ).toContain("Type-level match references unknown dependent parameter other");

    expect(
      typeSyntaxErrors(parseSingleType(`(-> [fmt (Union :json :csv)] (match fmt :json Int))`)),
    ).toContain("Non-exhaustive type-level match on fmt: missing :csv");

    expect(
      typeSyntaxErrors(parseSingleType(`(-> [k (Union :a :b)] [k (Union :a :b)] (match k :a Int :b String))`)),
    ).toContain("Duplicate dependent parameter k");
  });
});

describe("Lightweight Pi types — HM typechecking, evaluator, and VM parity", () => {
  test("checks pure Pi function definitions and reduces concrete call-site return types", async () => {
    const program = `
(: parse-as (-> [fmt (Union :json :csv)] String
  (match fmt
    :json String
    :csv (List String))))
(define parse-as [fmt raw]
  (match fmt
    :json (str "json:" raw)
    :csv [raw]))

(: as-json String)
(define as-json (parse-as :json "payload"))

(: as-csv (List String))
(define as-csv (parse-as :csv "a,b"))

[as-json (first as-csv)]
`;
    const res = await typecheck(program);
    expect(res.diagnostics).toEqual([]);
    expect(res.type).toBe("List<String>");

    const treeVal = await evalTree(program);
    const vmVal = evalVM(program);
    expect(treeVal).toEqual(vmVal);
  });

  test("rejects Pi function arm returning the wrong type for its branch", async () => {
    const bad = `
(: parse-as (-> [fmt (Union :json :csv)] String
  (match fmt
    :json Int
    :csv String)))
(define parse-as [fmt raw]
  (match fmt
    :json raw
    :csv raw))
`;
    const err = await typecheckFails(bad);
    expect(err.message).toContain("Expected Int, found String");
  });

  test("rejects concrete call-site misuse of reduced Pi return type", async () => {
    const bad = `
(: parse-as (-> [fmt (Union :json :csv)] String
  (match fmt
    :json Int
    :csv String)))
(define parse-as [fmt raw]
  (match fmt
    :json 42
    :csv raw))

(: wrong String)
(define wrong (parse-as :json "x"))
`;
    const err = await typecheckFails(bad);
    expect(err.message).toContain("Expected String, found Int");
  });

  test("reduces union-typed call-site arguments to Union of matching arms", async () => {
    const program = `
(: parse-as (-> [fmt (Union :json :csv)] String
  (match fmt
    :json Int
    :csv String)))
(define parse-as [fmt raw]
  (match fmt
    :json 1
    :csv raw))

(: run-any (-> (Union :json :csv) String (Union Int String)))
(define run-any [f raw]
  (parse-as f raw))

(run-any :csv "ok")
`;
    const res = await typecheck(program);
    expect(res.diagnostics).toEqual([]);
    expect(res.type).toBe("Union<Int, String>");
  });

  test("preserves dependent match type when delegating from an enclosing Pi function", async () => {
    const program = `
(: inner (-> [k (Union :a :b)] (match k :a Int :b String)))
(define inner [k]
  (match k
    :a 10
    :b "hi"))

(: outer (-> [mode (Union :a :b)] (match mode :a Int :b String)))
(define outer [m]
  (inner m))

(: x Int)
(define x (outer :a))
(: y String)
(define y (outer :b))
x
`;
    const res = await typecheck(program);
    expect(res.diagnostics).toEqual([]);
    expect(res.type).toBe("Int");
  });

  test("combines GADT state machines with Pi transitions and catches invalid arm or call", async () => {
    const valid = `${ORDER_PI_PROGRAM}
(: shipped (Order :shipped))
(define shipped (ship (transition (Draft {:id "o-1" :total 100}) :pay)))
shipped
`;
    const okRes = await typecheck(valid);
    expect(okRes.diagnostics).toEqual([]);
    expect(okRes.type).toBe("Order<:shipped>");

    // Evaluator + VM parity
    const treeVal = await evalTree(valid);
    const vmVal = evalVM(valid);
    expect(treeVal).toEqual(vmVal);

    // Calling ship on cancelled transition must be rejected at compile time
    const badCall = `${ORDER_PI_PROGRAM}
(ship (transition (Draft {:id "o-1" :total 100}) :cancel))
`;
    const badCallErr = await typecheckFails(badCall);
    expect(badCallErr.message).toContain("Expected :paid, found :cancelled");

    // Returning Cancelled in the :pay arm must be rejected at compile time
    const badDef = `
(type (Order s)
  (Tagged
    (Draft     {:id String :total Int}                 :returns (Order :draft))
    (Paid      {:id String :total Int :receipt String} :returns (Order :paid))
    (Cancelled {:id String}                            :returns (Order :cancelled))))

(: transition (-> (Order :draft) [action (Union :pay :cancel)]
  (match action
    :pay (Order :paid)
    :cancel (Order :cancelled))))
(define transition [order action]
  (match action
    :pay (match order (Draft {:id id}) (Cancelled {:id id}))
    :cancel (match order (Draft {:id id}) (Cancelled {:id id}))))
`;
    const badDefErr = await typecheckFails(badDef);
    expect(badDefErr.message).toContain("Expected :paid, found :cancelled");
  });

  test("supports wildcard fallback arm and non-exhaustive diagnostic in type-level match", async () => {
    const withWild = `
(: tag-code (-> [k (Union :a :b :c)] (match k :a Int _ String)))
(define tag-code [k]
  (match k
    :a 1
    _ "other"))

(: n Int)
(define n (tag-code :a))
(: s String)
(define s (tag-code :c))
[n]
`;
    const okRes = await typecheck(withWild);
    expect(okRes.diagnostics).toEqual([]);

    const missingCase = `
(: bad-sig (-> [k (Union :a :b)] (match k :a Int)))
(define bad-sig [k]
  (match k :a 1 :b 2))
`;
    const badErr = await typecheckFails(missingCase);
    expect(badErr.message).toContain("Non-exhaustive type-level match on k: missing :b");
  });
});

const PI_EFFECT_PROGRAM = `
(import "forma:effect" [pure])

(type (Order s)
  (Tagged
    (Draft     {:id String :total Int}                 :returns (Order :draft))
    (Paid      {:id String :total Int :receipt String} :returns (Order :paid))
    (Cancelled {:id String}                            :returns (Order :cancelled))))

(error GatewayError {:reason String})

(service Gateway
  (: charge (-> Int (Effect String [GatewayError] []))))

(: transition-pure (-> (Order :draft) [action (Union :pay :cancel)]
  (match action
    :pay (Order :paid)
    :cancel (Order :cancelled))))
(define transition-pure [order action]
  (match action
    :pay (match order (Draft {:id id :total total}) (Paid {:id id :total total :receipt "local"}))
    :cancel (match order (Draft {:id id}) (Cancelled {:id id}))))

(: transition-effect (-> (Order :draft) [action (Union :pay :cancel)]
  (Effect (match action :pay (Order :paid) :cancel (Order :cancelled))
          [GatewayError]
          [Gateway.charge])))
(define transition-effect [order action]
  (match action
    :pay (match order
           (Draft {:id id :total total})
           (do! [receipt (Gateway.charge total)]
             (pure (Paid {:id id :total total :receipt receipt}))))
    :cancel (match order
              (Draft {:id id})
              (pure (Cancelled {:id id})))))

(layer GatewayMock :provides Gateway
  (define charge [amount] (pure (str "RCPT-" amount))))
`;

describe("Lightweight Pi types — Effect TypeScript elaboration and runtime", () => {
  test("elaborates pure and Effect Pi functions into strict generic conditional TypeScript", () => {
    const gen = generateEffectProgram(PI_EFFECT_PROGRAM);
    expect(gen.diagnostics).toEqual([]);
    expect(gen.ok).toBe(true);
    const code = gen.code ?? "";
    expect(code).toContain('<Action extends "pay" | "cancel">');
    expect(code).toContain('Action extends "pay" ? Order<"paid"> : Order<"cancelled">');
    expect(code).toContain(
      'Effect.Effect<Action extends "pay" ? Order<"paid"> : Order<"cancelled">, GatewayError, Gateway>',
    );
    expect(typecheckGeneratedTs(code)).toEqual([]);
  }, 30_000);

  test("executes Pi-typed Effect operations in-process against mock layers", async () => {
    const payProgram = `${PI_EFFECT_PROGRAM}
(: __repl (Effect (Order :paid) [GatewayError] []))
(define __repl
  (provide
    (transition-effect (Draft {:id "o-1" :total 50}) :pay)
    GatewayMock))
`;
    const payExit = await runEffectProgram(payProgram);
    expect(payExit).toMatchObject({
      exit: "success",
      value: { _tag: "Paid", id: "o-1", total: 50, receipt: "RCPT-50" },
    });

    const cancelProgram = `${PI_EFFECT_PROGRAM}
(: __repl (Effect (Order :cancelled) [GatewayError] []))
(define __repl
  (provide
    (transition-effect (Draft {:id "o-2" :total 99}) :cancel)
    GatewayMock))
`;
    const cancelExit = await runEffectProgram(cancelProgram);
    expect(cancelExit).toMatchObject({
      exit: "success",
      value: { _tag: "Cancelled", id: "o-2" },
    });
  });

  test("rejects invalid Pi Effect operation arm at compile time", () => {
    const bad = `${PI_EFFECT_PROGRAM}
(: bad-transition (-> (Order :draft) [action (Union :pay :cancel)]
  (Effect (match action :pay (Order :paid) :cancel (Order :cancelled))
          [GatewayError]
          [Gateway.charge])))
(define bad-transition [order action]
  (match action
    :pay (match order (Draft {:id id}) (pure (Cancelled {:id id})))
    :cancel (match order (Draft {:id id}) (pure (Cancelled {:id id})))))
`;
    const gen = generateEffectProgram(bad);
    expect(gen.ok).toBe(false);
    expect(gen.diagnostics.some((d) => d.code === "typecheck/type-mismatch")).toBe(true);
  });
});
