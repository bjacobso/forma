import { deepStrictEqual } from "node:assert/strict";
import { Effect } from "effect";
import type { EffectFacadeEntry, EffectModuleEntry, EffectSdkOptions } from "../descriptor/effect-sdk.js";
import { elaborateUnits, prepareProgramSource } from "../descriptor/elaborate.js";
import type { Diagnostic } from "../diagnostic/diagnostic.js";
import { camelIdentifier, typeName } from "../mechanics/naming.js";
import type { SExpr } from "../reader/types.js";
import { withFileResolver, type FileResolver } from "../source/files.js";
import { head, name } from "../surface/effect.js";
import { isFileHole, resolveFileHole } from "../surface/file-hole.js";
import { matchFormSyntax } from "../surface/form.js";
import { resolveTypeAlias } from "../surface/type-alias.js";
import { literal } from "./builder-examples.js";

interface SdkModule {
  make(input: unknown): unknown;
  makeEffect(input: unknown): Effect.Effect<unknown, unknown>;
  decodeSync(input: unknown): unknown;
  decode(input: unknown): Effect.Effect<unknown, unknown>;
}

export type EffectSdkExpressionAdapter<T> = (expression: SExpr, context: {
  readonly form: string;
  readonly hole: string;
  readonly type: SExpr;
  readonly contract: string | undefined;
}) => T;

export interface EffectSdkParityOptions extends Pick<EffectSdkOptions, "prelude" | "forms" | "expressionInputs"> {
  /** Compiled index.js, including modules for nested calls. */
  readonly sdk: Readonly<Record<string, SdkModule>>;
  /** Additionally exercise the emitted functions, including children and expected failures. */
  readonly facade?: {
    /** Pair facade entries with facade.js or module entries with modules/index.js. */
    readonly entries: readonly (EffectFacadeEntry | EffectModuleEntry)[];
    readonly exports: Readonly<Record<string, unknown>>;
    /** For each adapted form.hole, supply a host argument from the lowered input and source. */
    readonly adapters?: Readonly<Record<string, (value: unknown, expression: SExpr) => unknown>>;
  };
  readonly fileResolver?: FileResolver;
  /** Same form.hole keys as expressionInputs. No implicit evaluator for Expr. */
  readonly expressionAdapters?: Readonly<Record<string, EffectSdkExpressionAdapter<unknown>>>;
  /** Replace descriptor examples with explicit programs. Earlier declarations provide setup. */
  readonly examples?: readonly Example[];
  /** Append explicit examples to the selected corpus, including setup for scope-dependent forms. */
  readonly additionalExamples?: readonly Example[];
  /** Require an independent top-level comparison for the first nested call of each remaining selected form. */
  readonly replayNested?: boolean;
  /** Expect a located source error and the same input diagnostic from both SDK constructors. */
  readonly rejections?: readonly EffectSdkRejection[];
}

interface Example { readonly source: string; readonly sourceId: string }

export interface EffectSdkRejection extends Example {
  readonly form: string;
  readonly code: string;
}

type Stage = "elaborate" | "input" | "adapter" | "facade" | keyof SdkModule;
export interface EffectSdkParityCase {
  readonly sourceId: string;
  /** Replayed as a top-level call using the enclosing example's setup declarations. */
  readonly standalone?: true;
  readonly target?: string;
  readonly nested: readonly string[];
  readonly status: "passed" | "rejected" | "failed" | "unsupported";
  readonly diagnostic?: {
    readonly stage: Stage;
    readonly path: readonly string[];
    readonly message: string;
    readonly missingAdapter?: string;
    readonly sourceDiagnostics?: readonly Diagnostic[];
  };
}

export interface EffectSdkParityReport {
  readonly ok: boolean;
  readonly passed: number;
  readonly rejected: number;
  readonly failed: number;
  readonly unsupported: number;
  readonly cases: readonly EffectSdkParityCase[];
  readonly direct: readonly string[];
  readonly nestedOnly: readonly string[];
  readonly uncovered: readonly string[];
  readonly missingAdapters: readonly string[];
}

class Unsupported extends Error {
  constructor(message: string, readonly missingAdapter?: string) { super(message); }
}

function expectInputError(error: unknown, expected: EffectSdkRejection) {
  if (!(error instanceof Error && "code" in error && error.code === expected.code &&
      "form" in error && error.form === expected.form)) {
    throw new Error(`Expected ${expected.form} to reject with ${expected.code}, got ${String(error)}`);
  }
}

// Construct arguments separately so a throwing host adapter cannot satisfy a
// rejection that must come from the generated function itself.
function facadeCall(facade: NonNullable<EffectSdkParityOptions["facade"]>, form: string,
  input: Readonly<Record<string, unknown>>, bindings: ReadonlyMap<string, SExpr>): () => unknown {
  const matches = facade.entries.filter(entry => entry.form === form);
  const entry = matches[0];
  if (!entry || matches.length !== 1 || entry.sdkExport !== typeName(form)) {
    throw new Unsupported("Expected one generated facade entry for " + form);
  }
  const grouped = "module" in entry;
  const container = grouped ? facade.exports[entry.module] : facade.exports;
  const member = grouped ? entry.member : entry.functionName;
  if (!container || typeof container !== "object" || (grouped && !Object.hasOwn(facade.exports, entry.module))) {
    throw new Unsupported("Missing SDK module for " + form);
  }
  const fn: unknown = Object.hasOwn(container, member) ? Reflect.get(container, member) : undefined;
  if (typeof fn !== "function") {
    throw new Unsupported("Missing facade function " + member + " for " + form);
  }
  const args: unknown[] = [];
  const keywords: Record<string, unknown> = Object.create(null);
  let inserted = false;
  for (const slot of entry.slots) {
    let value = Object.hasOwn(input, slot.inputKey) ? input[slot.inputKey] : undefined;
    if (slot.adapted && value !== undefined) {
      const key = form + "." + slot.hole;
      const convert = facade.adapters?.[key];
      if (!convert) throw new Unsupported("Provide facade.adapters[" + JSON.stringify(key) + "]", key);
      const expression = bindings.get(slot.hole);
      if (!expression) throw new Unsupported("Missing source argument for " + key);
      value = convert(value, expression);
    }
    if (slot.kind === "option") {
      if (!inserted) {
        args.push(keywords);
        inserted = true;
      }
      if (value !== undefined) keywords[slot.publicKey] = value;
    } else if (slot.kind === "repeated") {
      if (value === undefined) continue;
      if (!Array.isArray(value)) throw new Unsupported("Expected repeated arguments for " + slot.hole);
      args.push(...value);
    } else args.push(value);
  }
  return () => fn(...args);
}

async function replay(options: EffectSdkParityOptions, source: string, sourceId: string,
  rejection?: EffectSdkRejection, candidates?: Map<string, Example>): Promise<EffectSdkParityCase> {
  const { prelude, fileResolver } = options;
  const nested = new Set<string>();
  const calls = new Map<string, SExpr>();
  let stage: Stage = "elaborate";
  let path: string[] = [];
  let target: string | undefined;
  let sourceDiagnostics: readonly Diagnostic[] | undefined;
  let rejectedCall: SExpr | undefined;
  const matched = Symbol("matched input rejection");

  async function call(expr: SExpr, parents: string[], oracle?: { payload: unknown }): Promise<unknown> {
    stage = "input";
    const form = head(expr);
    path = [...parents, form ?? "<expression>"];
    const spec = form && prelude.descriptions.get(form)?.surface;
    if (!form || !spec) throw new Unsupported("Expected a literal surface form application");
    const id = typeName(form);
    if (!Object.hasOwn(options.sdk, id)) throw new Unsupported("Include " + form + " in the generated SDK");
    const module = options.sdk[id]!;
    const bindings = matchFormSyntax(spec, expr);
    if (candidates && parents.length && !calls.has(form)) calls.set(form, expr);
    const fields: [string, unknown][] = [];

    const lower = async (type: SExpr, value: SExpr, hole: string, at: string[]): Promise<unknown> => {
      path = at;
      stage = "input";
      const t = resolveTypeAlias(type, spec.types);
      const op = head(t);
      if (t._tag === "List" && op === "Optional") {
        return lower(t.items[1]!, value, hole, at);
      }
      if (t._tag === "List" && op === "Nullable") {
        return name(value) === "nil" ? null : lower(t.items[1]!,value,hole,at);
      }
      if (t._tag === "List" && op === "Option") {
        if (name(value) === "None" || name(value) === "Option.None") return {_tag:"None"};
        if (value._tag === "List" && ["Some","Option.Some"].includes(head(value) ?? "") && value.items.length === 2) {
          return {_tag:"Some",value:await lower(t.items[1]!,value.items[1]!,hole,at)};
        }
        throw new Unsupported("Expected None or (Some value) for " + hole);
      }
      if (t._tag === "List" && op === "List") {
        if (value._tag !== "Vector") throw new Unsupported("Expected a vector or repeated child calls");
        const items: unknown[] = [];
        for (const [i, item] of value.items.entries()) {
          items.push(await lower(t.items[1]!, item, hole, [...at, String(i)]));
        }
        return items;
      }
      if (op === "Expr") {
        const key = form + "." + hole;
        const adapter = options.expressionAdapters?.[key];
        const contract = options.expressionInputs?.[key];
        if (!adapter) throw new Unsupported("Provide expressionAdapters[" + JSON.stringify(key) + "] for " + (contract ?? "Expr"), key);
        stage = "adapter";
        return adapter(value, { form, hole, type: t, contract });
      }
      if (isFileHole(t)) {
        const file = withFileResolver(fileResolver, () => resolveFileHole(value, t, sourceId, hole), sourceId).value;
        if (file.diagnostics.length) throw new Error(file.diagnostics.map(d => d.message).join("\n"));
        return literal(file.ref);
      }
      if (op === "Declares" || op === "Refers") {
        if (value._tag === "Str") return value.value;
        if (value._tag === "Sym" && !value.name.startsWith(":")) return value.name;
        throw new Unsupported("Expected an identifier or text reference");
      }
      const syntax = name(t) === "Syntax";
      if (value._tag === "List" && !syntax) {
        if (name(t) === "RuntimeExpr") throw new Unsupported("Runtime expressions need an explicit parity case");
        return call(value, at);
      }
      try { return literal(value, syntax); }
      catch (error) { throw new Unsupported(String(error)); }
    };

    for (const [hole, value] of bindings) {
      fields.push([camelIdentifier(hole), await lower(spec.holes.get(hole)!, value, hole, [...parents, form, hole])]);
    }
    path = [...parents, form];
    const input = Object.fromEntries(fields);
    stage = "facade";
    const invoke = options.facade && facadeCall(options.facade, form, input, bindings);
    stage = "make";
    if (rejection && expr === rejectedCall) {
      let thrown: unknown;
      try { module.make(input); } catch (error) { thrown = error; }
      expectInputError(thrown, rejection);
      stage = "makeEffect";
      const result = await Effect.runPromise(Effect.result(module.makeEffect(input)));
      if (result._tag === "Success") throw new Error("makeEffect accepted an invalid input");
      const failure = result.failure;
      expectInputError(failure instanceof Error ? failure.cause : undefined, rejection);
      if (invoke) {
        stage = "facade";
        let error: unknown;
        try { invoke(); } catch (cause) { error = cause; }
        expectInputError(error, rejection);
      }
      throw matched;
    }
    const made = module.make(input);
    // Nested calls have no independent top-level declaration. Check consistency
    // here and compare their composition to the enclosing declaration below.
    const expected = oracle ? oracle.payload : structuredClone(made);
    deepStrictEqual(made, expected);
    stage = "makeEffect";
    deepStrictEqual(await Effect.runPromise(module.makeEffect(input)), expected);
    stage = "decode";
    deepStrictEqual(await Effect.runPromise(module.decode(structuredClone(expected))), expected);
    stage = "decodeSync";
    deepStrictEqual(module.decodeSync(structuredClone(expected)), expected);
    if (invoke) {
      stage = "facade";
      deepStrictEqual(invoke(), expected);
    }
    if (!oracle) nested.add(form);
    return made;
  }

  try {
    const unit = prepareProgramSource({ sourceId, source });
    const expr = unit.syntax.at(-1);
    target = head(expr);
    const result = withFileResolver(fileResolver, () => elaborateUnits([unit], { prelude }), sourceId).value;
    if (rejection) {
      sourceDiagnostics = result.diagnostics;
      const errors = result.diagnostics.filter(d => d.severity === "error");
      const span = errors[0]?.span;
      if (result.ok || errors.length !== 1 || errors[0]?.code !== rejection.code || !span || span.sourceId !== sourceId) {
        throw new Error("Expected exactly one located source error " + rejection.code);
      }
      // Locate the innermost matching call. Replay only through the normal typed
      // input traversal, so a list in quoted syntax cannot earn a rejection.
      const visit = (node: SExpr) => {
        if (node.loc.start > span.startOffset || node.loc.end < span.endOffset) return;
        if (head(node) === rejection.form) rejectedCall = node;
        if (node._tag === "List" || node._tag === "Vector") node.items.forEach(visit);
      };
      if (expr) visit(expr);
      if (!expr || !rejectedCall) throw new Unsupported("Expected the diagnostic inside " + rejection.form + " in the final example");
      await call(expr, []);
      throw new Unsupported("Expected a reachable SDK call for " + rejection.form);
    }
    if (!result.ok) {
      sourceDiagnostics = result.diagnostics;
      throw new Error(result.diagnostics.map(d => d.message).join("\n"));
    }
    const declarations = result.declarations.filter(d => d.formIndex === unit.syntax.length - 1);
    const declaration = declarations[0];
    if (!expr || declarations.length !== 1 || !declaration ||
        declaration.formName !== target || declaration.origin.kind !== "authored") {
      throw new Unsupported("End the example with one directly authored declaration");
    }
    await call(expr, [], declaration);
    // Only typed child calls from successful examples qualify. Preserve the
    // importer for relative File holes and leave earlier declarations intact.
    if (candidates) {
      for (const [form, child] of calls) {
        if (!candidates.has(form)) candidates.set(form, {
          sourceId, source: source.slice(0, expr.loc.start) + source.slice(child.loc.start, child.loc.end),
        });
      }
    }
    return { sourceId, target: declaration.formName, nested: [...nested], status: "passed" };
  } catch (error) {
    if (error === matched && rejection) return {sourceId, target: rejection.form, nested: [...nested], status: "rejected"};
    const unsupported = error instanceof Unsupported;
    return {
      sourceId, ...(target && { target }), nested: [...nested],
      status: unsupported ? "unsupported" : "failed",
      diagnostic: {
        stage, path, message: error instanceof Error ? error.message : String(error),
        ...(sourceDiagnostics && { sourceDiagnostics }),
        ...(unsupported && error.missingAdapter && { missingAdapter: error.missingAdapter }),
      },
    };
  }
}

/** Replay in source order. Only successful enclosing comparisons earn coverage. */
export async function verifyEffectSdk(options: EffectSdkParityOptions): Promise<EffectSdkParityReport> {
  const examples = options.examples ?? options.forms.flatMap(form => {
    const descriptor = options.prelude.descriptions.get(form);
    if (!descriptor?.surface) throw new Error("Unknown surface form " + form);
    return (descriptor.examples ?? []).map((source, i) => ({ source, sourceId: form + "-" + (i + 1) + ".lisp" }));
  });
  const cases: EffectSdkParityCase[] = [];
  const candidates = options.replayNested ? new Map<string, Example>() : undefined;
  for (const {source, sourceId} of [...examples, ...(options.additionalExamples ?? [])]) {
    cases.push(await replay(options, source, sourceId, undefined, candidates));
  }
  if (candidates) {
    const direct = new Set(cases.filter(c => c.status === "passed").map(c => c.target));
    for (const [form, example] of candidates) {
      if (direct.has(form) || !options.forms.includes(form)) continue;
      const result = await replay(options, example.source, example.sourceId);
      cases.push({ ...result, standalone: true });
    }
  }
  for (const rejection of options.rejections ?? []) {
    cases.push(await replay(options, rejection.source, rejection.sourceId, rejection));
  }
  const passed = cases.filter(c => c.status === "passed");
  const rejected = cases.filter(c => c.status === "rejected").length;
  const direct = new Set(passed.map(c => c.target!));
  const nested = new Set(passed.flatMap(c => c.nested));
  const uncovered = options.forms.filter(f => !direct.has(f) && !nested.has(f));
  return {
    ok: cases.length > 0 && passed.length + rejected === cases.length && !uncovered.length,
    passed: passed.length,
    rejected,
    failed: cases.filter(c => c.status === "failed").length,
    unsupported: cases.filter(c => c.status === "unsupported").length,
    cases, direct: [...direct], nestedOnly: [...nested].filter(f => !direct.has(f)), uncovered,
    missingAdapters: [...new Set(cases.flatMap(c => c.diagnostic?.missingAdapter ?? []))],
  };
}
