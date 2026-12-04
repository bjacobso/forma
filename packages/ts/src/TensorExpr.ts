/** Prelude-defined declarative Tensor Expr DSL targeting @effect-torch/core (Effect 4).
 * This is an isolated TypeScript-engine prototype, not the general HM dialect.
 * Strictly browser-safe: zero node:* imports.
 */
import type { PackageableDeclaration } from "./artifact/artifact.js";
import type { Diagnostic } from "./diagnostic/diagnostic.js";
import { bootstrapFromSources, type BootstrappedPrelude } from "./descriptor/bootstrap.js";
import { elaborateProgram, sourceLocator } from "./descriptor/elaborate.js";
import { preludeSource, preludeSources } from "./Preludes.js";
import { parse, toSExprMany } from "./reader/index.js";
import type { Loc, SExpr } from "./reader/types.js";
import { head, name } from "./surface/effect.js";
import { camelIdentifier, propertyAccess, propertyName, typeName } from "./mechanics/naming.js";

// =============================================================================
// Prelude Source & Bootstrap
// =============================================================================

/** Embedded mirror of preludes/tensor-expr.lisp for browser-safe bootstrapping
 * before sources.generated.ts includes tensor-expr.lisp.
 */
export const defaultTensorExprPreludeSource = `; tensor-expr.lisp
; -----------------------------------------------------------------------------
; Purpose: Declarative tensor expression functions with static shape and dtype
;          declarations targeting @effect-torch/core (Effect 4).
; Requires: compiler.lisp; bootstrap separately from the ontology and HTTP API stacks.
; Used by: The optional TypeScript TensorExpr checker, reference evaluator, and
;          @effect-torch/core Effect 4 code generator.
; -----------------------------------------------------------------------------

; Supported element dtypes for tensor inputs, constants, and operations.
(type TensorDtype (Union :f32 :f64 :bf16 :i32))

; Supported pure declarative tensor expression operators.
(type TensorOp
  (Union :matmul :add :sub :mul :div :neg :relu :exp :log :sum :mean :reshape :transpose :const))

(type TensorFnIR
  {:kind "TensorFn" :name Symbol :inputs RuntimeExpr :body RuntimeExpr})

(form (tensor-fn name inputs body)
  "Declares a pure declarative tensor expression function with statically typed
   input shapes and dtypes. The TensorExpr linker checks concrete and symbolic
   dimensions, broadcasting, matmul inner dimensions, and dtypes, evaluates
   small tensors in JavaScript, and lowers to @effect-torch/core Effect 4 code."
  :examples
    [[(tensor-fn linear
        {:x {:shape [:B 4] :dtype :f32}
         :w {:shape [4 3] :dtype :f32}
         :b {:shape [3] :dtype :f32}}
        (relu (add (matmul x w) b)))]]
  :types {:name (Declares TensorFn) :inputs Syntax :body Syntax}
  :ir TensorFnIR
  {:kind "TensorFn" :name name :inputs inputs :body body})
`;

export function bootstrapTensorExprPreludes(preludeText?: string): BootstrappedPrelude {
  const bundled = (preludeSources as Readonly<Record<string, string>>)["tensor-expr.lisp"];
  return bootstrapFromSources(
    preludeSource("compiler.lisp"),
    preludeText ?? bundled ?? defaultTensorExprPreludeSource,
  );
}

// =============================================================================
// Public Types
// =============================================================================

export type TensorDtype = "f32" | "f64" | "bf16" | "i32";

/** A tensor dimension: concrete positive integer or symbolic dimension name (e.g. "B" for :B). */
export type TensorDim = number | string;

export interface TensorType {
  readonly shape: readonly TensorDim[];
  readonly dtype: TensorDtype;
}

export interface TensorInputSpec {
  readonly name: string;
  readonly type: TensorType;
  readonly loc: Loc;
}

export type TensorBinaryOp = "add" | "sub" | "mul" | "div" | "matmul";
export type TensorUnaryOp = "relu" | "neg" | "exp" | "log";
export type TensorReduceOp = "sum" | "mean";

export type NestedNumberArray = number | readonly NestedNumberArray[];

export type CheckedTensorExpr =
  | {
      readonly _tag: "Var";
      readonly name: string;
      readonly type: TensorType;
      readonly loc: Loc;
    }
  | {
      readonly _tag: "Const";
      readonly value: NestedNumberArray;
      readonly flatData: readonly number[];
      readonly type: TensorType;
      readonly loc: Loc;
    }
  | {
      readonly _tag: "Let";
      readonly bindings: readonly {
        readonly name: string;
        readonly value: CheckedTensorExpr;
        readonly loc: Loc;
      }[];
      readonly body: CheckedTensorExpr;
      readonly type: TensorType;
      readonly loc: Loc;
    }
  | {
      readonly _tag: "Binary";
      readonly op: TensorBinaryOp;
      readonly left: CheckedTensorExpr;
      readonly right: CheckedTensorExpr;
      readonly type: TensorType;
      readonly loc: Loc;
    }
  | {
      readonly _tag: "Unary";
      readonly op: TensorUnaryOp;
      readonly input: CheckedTensorExpr;
      readonly type: TensorType;
      readonly loc: Loc;
    }
  | {
      readonly _tag: "Reduce";
      readonly op: TensorReduceOp;
      readonly input: CheckedTensorExpr;
      readonly axis: number | undefined;
      readonly keepdim: boolean;
      readonly type: TensorType;
      readonly loc: Loc;
    }
  | {
      readonly _tag: "Reshape";
      readonly input: CheckedTensorExpr;
      readonly targetShape: readonly TensorDim[];
      readonly type: TensorType;
      readonly loc: Loc;
    }
  | {
      readonly _tag: "Transpose";
      readonly input: CheckedTensorExpr;
      readonly dim0: number;
      readonly dim1: number;
      readonly type: TensorType;
      readonly loc: Loc;
    };

export interface CheckedTensorFn {
  readonly name: string;
  readonly inputs: readonly TensorInputSpec[];
  readonly body: CheckedTensorExpr;
  readonly outputType: TensorType;
  readonly loc: Loc;
}

export interface TensorProgramOptions {
  readonly sourceId?: string;
  readonly preludeSource?: string;
}

export interface TensorProgramResult {
  readonly ok: boolean;
  readonly declarations: readonly PackageableDeclaration[];
  readonly diagnostics: readonly Diagnostic[];
  readonly functions: readonly CheckedTensorFn[];
  readonly code?: string;
}

export interface EvaluatedTensor {
  readonly shape: readonly number[];
  readonly dtype: TensorDtype;
  readonly value: NestedNumberArray;
}

// =============================================================================
// Formatting & Shape/Dtype Helpers
// =============================================================================

const VALID_DTYPES: ReadonlySet<TensorDtype> = new Set(["f32", "f64", "bf16", "i32"]);
const FLOAT_DTYPES: ReadonlySet<TensorDtype> = new Set(["f32", "f64", "bf16"]);
const BINARY_ELEMENTWISE_OPS = new Set<TensorBinaryOp>(["add", "sub", "mul", "div"]);
const UNARY_OPS = new Set<TensorUnaryOp>(["relu", "neg", "exp", "log"]);
const FLOAT_ONLY_UNARY_OPS = new Set<TensorUnaryOp>(["exp", "log"]);
const REDUCE_OPS = new Set<TensorReduceOp>(["sum", "mean"]);
const SYMBOLIC_DIM_PATTERN = /^:[A-Za-z][A-Za-z0-9_-]*$/;
const IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]*$/;

export function formatDim(dim: TensorDim): string {
  return typeof dim === "number" ? String(dim) : `:${dim}`;
}

export function formatShape(shape: readonly TensorDim[]): string {
  return `[${shape.map(formatDim).join(" ")}]`;
}

export function formatTensorType(t: TensorType): string {
  return `{:shape ${formatShape(t.shape)} :dtype :${t.dtype}}`;
}

/** Standard NumPy / PyTorch right-aligned broadcasting over concrete & symbolic dims. */
export function broadcastShapes(
  a: readonly TensorDim[],
  b: readonly TensorDim[],
): readonly TensorDim[] | undefined {
  const rank = Math.max(a.length, b.length);
  const result: TensorDim[] = new Array(rank);
  for (let i = 0; i < rank; i++) {
    const dimA = a[a.length - 1 - i];
    const dimB = b[b.length - 1 - i];
    if (dimA === undefined) {
      result[rank - 1 - i] = dimB!;
    } else if (dimB === undefined) {
      result[rank - 1 - i] = dimA;
    } else if (dimA === dimB) {
      result[rank - 1 - i] = dimA;
    } else if (dimA === 1) {
      result[rank - 1 - i] = dimB;
    } else if (dimB === 1) {
      result[rank - 1 - i] = dimA;
    } else {
      return undefined;
    }
  }
  return result;
}

interface SymbolicProduct {
  readonly concrete: number;
  readonly symbols: ReadonlyMap<string, number>;
}

function shapeProduct(dims: readonly TensorDim[]): SymbolicProduct {
  let concrete = 1;
  const symbols = new Map<string, number>();
  for (const d of dims) {
    if (typeof d === "number") {
      concrete *= d;
    } else {
      symbols.set(d, (symbols.get(d) ?? 0) + 1);
    }
  }
  return { concrete, symbols };
}

function resolveReshape(
  sourceShape: readonly TensorDim[],
  targetDims: readonly (TensorDim | -1)[],
): readonly TensorDim[] | undefined {
  const inferIndex = targetDims.indexOf(-1);
  if (inferIndex === -1) {
    const src = shapeProduct(sourceShape);
    const tgt = shapeProduct(targetDims as readonly TensorDim[]);
    if (src.concrete !== tgt.concrete || src.symbols.size !== tgt.symbols.size) {
      return undefined;
    }
    for (const [sym, count] of src.symbols) {
      if (tgt.symbols.get(sym) !== count) return undefined;
    }
    return targetDims as readonly TensorDim[];
  }

  // Only one -1 is allowed (checked by caller).
  const knownTarget = targetDims.filter((d): d is TensorDim => d !== -1);
  const src = shapeProduct(sourceShape);
  const tgt = shapeProduct(knownTarget);

  // Target symbols must be a sub-multiset of source symbols.
  const remainingSymbols: string[] = [];
  for (const [sym, tgtCount] of tgt.symbols) {
    const srcCount = src.symbols.get(sym) ?? 0;
    if (tgtCount > srcCount) return undefined;
  }
  for (const [sym, srcCount] of src.symbols) {
    const diff = srcCount - (tgt.symbols.get(sym) ?? 0);
    for (let i = 0; i < diff; i++) remainingSymbols.push(sym);
  }

  let inferred: TensorDim;
  if (remainingSymbols.length === 0) {
    if (tgt.concrete === 0 || src.concrete % tgt.concrete !== 0) return undefined;
    const quotient = src.concrete / tgt.concrete;
    if (!Number.isSafeInteger(quotient) || quotient < 1) return undefined;
    inferred = quotient;
  } else if (remainingSymbols.length === 1 && src.concrete === tgt.concrete) {
    inferred = remainingSymbols[0]!;
  } else {
    return undefined;
  }

  return targetDims.map((d) => (d === -1 ? inferred : d));
}

function normalizeAxis(axis: number, rank: number): number | undefined {
  if (!Number.isSafeInteger(axis)) return undefined;
  const normalized = axis < 0 ? rank + axis : axis;
  if (normalized < 0 || normalized >= rank) return undefined;
  return normalized;
}

// =============================================================================
// Static Shape & Dtype Checker + Linker
// =============================================================================

export function generateTensorProgram(
  source: string,
  options: TensorProgramOptions = {},
): TensorProgramResult {
  const sourceId = options.sourceId ?? "tensor.lisp";
  const sourceSpan = sourceLocator(source, sourceId);
  const locate = (loc: Loc) => {
    const prefix = source.slice(0, loc.start);
    return sourceSpan({
      ...loc,
      line: prefix.split("\n").length,
      col: loc.start - prefix.lastIndexOf("\n"),
    });
  };

  const diagnostics: Diagnostic[] = [];
  let declarations: readonly PackageableDeclaration[] = [];
  const functions: CheckedTensorFn[] = [];

  const report = (
    e: SExpr | Loc,
    code: string,
    message: string,
    phase: Diagnostic["phase"] = "typecheck",
  ) => {
    const loc = "_tag" in e ? e.loc : e;
    diagnostics.push({
      code: `tensor/${code}`,
      message,
      severity: "error",
      phase,
      span: locate(loc),
    });
  };

  const result = (code?: string): TensorProgramResult => {
    const ok = !diagnostics.some((d) => d.severity === "error");
    return {
      ok,
      declarations,
      diagnostics,
      functions: ok ? functions : [],
      ...(code !== undefined && ok ? { code } : {}),
    };
  };

  try {
    const parsed = parse(source);
    if (parsed.errors.length > 0) {
      for (const error of parsed.errors) {
        report(
          error.loc ?? { start: 0, end: source.length, line: 1, col: 1 },
          "parse",
          error.message,
          "parse",
        );
      }
      return result();
    }

    const authored = toSExprMany(parsed.redTree);
    const prelude = bootstrapTensorExprPreludes(options.preludeSource);
    const domain = authored.filter((e) => prelude.descriptions.get(head(e) ?? "")?.surface);

    for (const form of authored) {
      if (!domain.includes(form)) {
        report(
          form,
          "top-level-form",
          `Unexpected top-level form "${head(form) ?? form._tag}"; expected (tensor-fn name inputs body).`,
        );
      }
    }
    if (diagnostics.length > 0) return result();

    const projected = elaborateProgram(source, { prelude, sourceId });
    diagnostics.push(...projected.diagnostics);
    declarations = projected.declarations;
    if (!projected.ok) return result();

    if (domain.length === 0) {
      report(
        { start: 0, end: Math.min(source.length, 1), line: 1, col: 1 },
        "cardinality",
        "Expected at least one (tensor-fn ...) declaration.",
      );
      return result();
    }

    const seenFnNames = new Set<string>();
    for (const form of domain) {
      const checkedFn = checkTensorFnForm(form, seenFnNames, report);
      if (checkedFn) functions.push(checkedFn);
    }

    if (diagnostics.length > 0) return result();

    const code = emitEffectTorchModule(functions, report);
    return result(code);
  } catch (error) {
    const loc: Loc =
      error instanceof Error && "loc" in error
        ? (error.loc as Loc)
        : { start: 0, end: source.length, line: 1, col: 1 };
    report(loc, "syntax", error instanceof Error ? error.message : String(error), "parse");
    return result();
  }
}

type ReportFn = (e: SExpr | Loc, code: string, message: string, phase?: Diagnostic["phase"]) => void;

function checkTensorFnForm(
  form: SExpr,
  seenFnNames: Set<string>,
  report: ReportFn,
): CheckedTensorFn | undefined {
  if (form._tag !== "List" || form.items.length !== 4) {
    report(form, "syntax", "Write a tensor function as (tensor-fn name {:x {:shape [...] :dtype :f32}} body).");
    return undefined;
  }

  const [, nameNode, inputsNode, bodyNode] = form.items;
  const fnName = name(nameNode);
  if (!fnName || !IDENTIFIER_PATTERN.test(fnName)) {
    report(nameNode ?? form, "fn-name", "tensor-fn requires a valid symbol name.");
    return undefined;
  }
  if (seenFnNames.has(fnName)) {
    report(nameNode!, "duplicate-fn", `Duplicate tensor-fn "${fnName}".`);
    return undefined;
  }
  seenFnNames.add(fnName);

  const inputs = parseInputsMap(inputsNode!, report);
  if (!inputs) return undefined;

  const env = new Map<string, TensorType>();
  for (const input of inputs) {
    env.set(input.name, input.type);
  }

  const checkedBody = checkTensorExpr(bodyNode!, env, report);
  if (!checkedBody) return undefined;

  return {
    name: fnName,
    inputs,
    body: checkedBody,
    outputType: checkedBody.type,
    loc: form.loc,
  };
}

function parseInputsMap(node: SExpr, report: ReportFn): readonly TensorInputSpec[] | undefined {
  if (node._tag !== "Map") {
    report(node, "inputs", "tensor-fn inputs must be a map of {:name {:shape [...] :dtype :f32}}.");
    return undefined;
  }

  const specs: TensorInputSpec[] = [];
  const seen = new Set<string>();
  let ok = true;

  for (const [keyNode, specNode] of node.pairs) {
    const rawKey = name(keyNode);
    const paramName = rawKey?.startsWith(":") ? rawKey.slice(1) : rawKey;
    if (!paramName || !IDENTIFIER_PATTERN.test(paramName)) {
      report(keyNode, "input-name", "Input names must be keywords or identifiers such as :x.");
      ok = false;
      continue;
    }
    if (seen.has(paramName)) {
      report(keyNode, "duplicate-input", `Duplicate input "${paramName}".`);
      ok = false;
      continue;
    }
    seen.add(paramName);

    const parsedType = parseTensorTypeSpec(specNode, report);
    if (!parsedType) {
      ok = false;
      continue;
    }
    specs.push({ name: paramName, type: parsedType, loc: keyNode.loc });
  }

  return ok ? specs : undefined;
}

function parseTensorTypeSpec(node: SExpr, report: ReportFn): TensorType | undefined {
  if (node._tag !== "Map") {
    report(node, "input-spec", "Each input spec must be a map {:shape [...] :dtype :f32}.");
    return undefined;
  }

  let shapeNode: SExpr | undefined;
  let dtypeNode: SExpr | undefined;
  let ok = true;

  for (const [k, v] of node.pairs) {
    const key = name(k);
    if (key === ":shape") {
      shapeNode = v;
    } else if (key === ":dtype") {
      dtypeNode = v;
    } else {
      report(k, "input-spec-key", `Unknown input spec key "${key ?? k._tag}"; expected :shape or :dtype.`);
      ok = false;
    }
  }

  if (!shapeNode) {
    report(node, "missing-shape", "Input spec is missing required :shape [...].");
    ok = false;
  }
  if (!dtypeNode) {
    report(node, "missing-dtype", "Input spec is missing required :dtype (:f32, :f64, :bf16, or :i32).");
    ok = false;
  }
  if (!ok || !shapeNode || !dtypeNode) return undefined;

  const shape = parseShapeVector(shapeNode, false, report) as readonly TensorDim[] | undefined;
  const dtype = parseDtype(dtypeNode, report);
  if (!shape || !dtype) return undefined;

  return { shape, dtype };
}

function parseDtype(node: SExpr, report: ReportFn): TensorDtype | undefined {
  const raw = name(node);
  if (raw?.startsWith(":")) {
    const candidate = raw.slice(1) as TensorDtype;
    if (VALID_DTYPES.has(candidate)) return candidate;
  }
  report(
    node,
    "invalid-dtype",
    `Invalid dtype ${raw ?? node._tag}; expected one of :f32, :f64, :bf16, :i32.`,
  );
  return undefined;
}

function parseShapeVector(
  node: SExpr,
  allowInfer: boolean,
  report: ReportFn,
): readonly (TensorDim | -1)[] | undefined {
  if (node._tag !== "Vector") {
    report(node, "invalid-shape", "Shape must be a vector of positive integers or symbolic dims like [:B 4].");
    return undefined;
  }

  const dims: (TensorDim | -1)[] = [];
  let inferCount = 0;
  let ok = true;

  for (const item of node.items) {
    if (item._tag === "Num") {
      if (allowInfer && item.value === -1 && item.numericKind !== "float") {
        inferCount += 1;
        if (inferCount > 1) {
          report(item, "reshape-infer", "reshape target shape may contain at most one -1 dimension.");
          ok = false;
        } else {
          dims.push(-1);
        }
      } else if (Number.isSafeInteger(item.value) && item.value >= 1 && item.numericKind !== "float") {
        dims.push(item.value);
      } else {
        report(
          item,
          "invalid-dim",
          `Invalid dimension ${item.value}; dimensions must be positive integers${allowInfer ? ", -1," : ""} or symbolic keywords like :B.`,
        );
        ok = false;
      }
    } else if (item._tag === "Sym" && SYMBOLIC_DIM_PATTERN.test(item.name)) {
      dims.push(item.name.slice(1));
    } else {
      report(
        item,
        "invalid-dim",
        `Invalid dimension; expected a positive integer${allowInfer ? ", -1," : ""} or symbolic keyword like :B.`,
      );
      ok = false;
    }
  }

  return ok ? dims : undefined;
}

function checkTensorExpr(
  node: SExpr,
  env: ReadonlyMap<string, TensorType>,
  report: ReportFn,
): CheckedTensorExpr | undefined {
  if (node._tag === "Sym") {
    const found = env.get(node.name);
    if (!found) {
      report(node, "unbound-symbol", `Unbound tensor "${node.name}".`);
      return undefined;
    }
    return { _tag: "Var", name: node.name, type: found, loc: node.loc };
  }

  if (node._tag !== "List" || node.items.length === 0) {
    report(node, "invalid-expr", "Expected a tensor variable or operator call such as (matmul x w).");
    return undefined;
  }

  const op = name(node.items[0]);
  if (!op) {
    report(node.items[0]!, "invalid-op", "Operator position must be a symbol.");
    return undefined;
  }

  // (let [name expr ...] body)
  if (op === "let") {
    if (node.items.length !== 3 || node.items[1]?._tag !== "Vector") {
      report(node, "let-syntax", "Write let as (let [name expr ...] body).");
      return undefined;
    }
    const bindingsVec = node.items[1];
    if (bindingsVec.items.length % 2 !== 0) {
      report(bindingsVec, "let-syntax", "let bindings vector must have an even number of forms (name expr pairs).");
      return undefined;
    }
    const localEnv = new Map(env);
    const bindings: { readonly name: string; readonly value: CheckedTensorExpr; readonly loc: Loc }[] = [];
    for (let i = 0; i < bindingsVec.items.length; i += 2) {
      const bindSym = bindingsVec.items[i]!;
      const bindExpr = bindingsVec.items[i + 1]!;
      const bindName = name(bindSym);
      if (!bindName || !IDENTIFIER_PATTERN.test(bindName)) {
        report(bindSym, "let-binding", "let binding name must be a valid identifier.");
        return undefined;
      }
      const checkedVal = checkTensorExpr(bindExpr, localEnv, report);
      if (!checkedVal) return undefined;
      localEnv.set(bindName, checkedVal.type);
      bindings.push({ name: bindName, value: checkedVal, loc: bindSym.loc });
    }
    const checkedBody = checkTensorExpr(node.items[2]!, localEnv, report);
    if (!checkedBody) return undefined;
    return {
      _tag: "Let",
      bindings,
      body: checkedBody,
      type: checkedBody.type,
      loc: node.loc,
    };
  }

  // (const value) or (const value :dtype :f32)
  if (op === "const") {
    return checkConstExpr(node, report);
  }

  // Binary elementwise ops: (add a b), (sub a b), (mul a b), (div a b)
  if (BINARY_ELEMENTWISE_OPS.has(op as TensorBinaryOp)) {
    if (node.items.length !== 3) {
      report(node, "arity", `${op} expects 2 arguments; got ${node.items.length - 1}.`);
      return undefined;
    }
    const left = checkTensorExpr(node.items[1]!, env, report);
    const right = checkTensorExpr(node.items[2]!, env, report);
    if (!left || !right) return undefined;

    if (left.type.dtype !== right.type.dtype) {
      report(
        node,
        "dtype-mismatch",
        `${op} requires matching dtypes; got :${left.type.dtype} and :${right.type.dtype}.`,
      );
      return undefined;
    }
    const outShape = broadcastShapes(left.type.shape, right.type.shape);
    if (!outShape) {
      report(
        node,
        "broadcast-mismatch",
        `Cannot broadcast shapes ${formatShape(left.type.shape)} and ${formatShape(right.type.shape)} in ${op}.`,
      );
      return undefined;
    }
    return {
      _tag: "Binary",
      op: op as TensorBinaryOp,
      left,
      right,
      type: { shape: outShape, dtype: left.type.dtype },
      loc: node.loc,
    };
  }

  // (matmul a b)
  if (op === "matmul") {
    if (node.items.length !== 3) {
      report(node, "arity", `matmul expects 2 arguments; got ${node.items.length - 1}.`);
      return undefined;
    }
    const left = checkTensorExpr(node.items[1]!, env, report);
    const right = checkTensorExpr(node.items[2]!, env, report);
    if (!left || !right) return undefined;

    if (left.type.dtype !== right.type.dtype) {
      report(
        node,
        "dtype-mismatch",
        `matmul requires matching dtypes; got :${left.type.dtype} and :${right.type.dtype}.`,
      );
      return undefined;
    }

    const a = left.type.shape;
    const b = right.type.shape;
    if (a.length === 0 || b.length === 0) {
      report(
        node,
        "matmul-rank",
        `matmul requires operands of rank >= 1; got ${formatShape(a)} and ${formatShape(b)}.`,
      );
      return undefined;
    }

    let outShape: readonly TensorDim[];
    if (a.length === 1 && b.length === 1) {
      if (a[0] !== b[0]) {
        report(
          node,
          "matmul-shape",
          `matmul inner dimensions do not match: ${formatDim(a[0]!)} vs ${formatDim(b[0]!)} for shapes ${formatShape(a)} and ${formatShape(b)}.`,
        );
        return undefined;
      }
      outShape = [];
    } else if (a.length >= 2 && b.length === 1) {
      const kA = a[a.length - 1]!;
      const kB = b[0]!;
      if (kA !== kB) {
        report(
          node,
          "matmul-shape",
          `matmul inner dimensions do not match: ${formatDim(kA)} vs ${formatDim(kB)} for shapes ${formatShape(a)} and ${formatShape(b)}.`,
        );
        return undefined;
      }
      outShape = a.slice(0, -1);
    } else if (a.length === 1 && b.length >= 2) {
      const kA = a[0]!;
      const kB = b[b.length - 2]!;
      if (kA !== kB) {
        report(
          node,
          "matmul-shape",
          `matmul inner dimensions do not match: ${formatDim(kA)} vs ${formatDim(kB)} for shapes ${formatShape(a)} and ${formatShape(b)}.`,
        );
        return undefined;
      }
      outShape = [...b.slice(0, -2), b[b.length - 1]!];
    } else {
      const m = a[a.length - 2]!;
      const kA = a[a.length - 1]!;
      const kB = b[b.length - 2]!;
      const n = b[b.length - 1]!;
      if (kA !== kB) {
        report(
          node,
          "matmul-shape",
          `matmul inner dimensions do not match: ${formatDim(kA)} vs ${formatDim(kB)} for shapes ${formatShape(a)} and ${formatShape(b)}.`,
        );
        return undefined;
      }
      const batchA = a.slice(0, -2);
      const batchB = b.slice(0, -2);
      const batchOut = broadcastShapes(batchA, batchB);
      if (!batchOut) {
        report(
          node,
          "broadcast-mismatch",
          `Cannot broadcast matmul batch dimensions ${formatShape(batchA)} and ${formatShape(batchB)}.`,
        );
        return undefined;
      }
      outShape = [...batchOut, m, n];
    }

    return {
      _tag: "Binary",
      op: "matmul",
      left,
      right,
      type: { shape: outShape, dtype: left.type.dtype },
      loc: node.loc,
    };
  }

  // Unary ops: (relu x), (neg x), (exp x), (log x)
  if (UNARY_OPS.has(op as TensorUnaryOp)) {
    if (node.items.length !== 2) {
      report(node, "arity", `${op} expects 1 argument; got ${node.items.length - 1}.`);
      return undefined;
    }
    const input = checkTensorExpr(node.items[1]!, env, report);
    if (!input) return undefined;
    if (FLOAT_ONLY_UNARY_OPS.has(op as TensorUnaryOp) && !FLOAT_DTYPES.has(input.type.dtype)) {
      report(
        node,
        "dtype-unsupported",
        `${op} requires a floating-point dtype (:f32, :f64, :bf16); got :${input.type.dtype}.`,
      );
      return undefined;
    }
    return {
      _tag: "Unary",
      op: op as TensorUnaryOp,
      input,
      type: input.type,
      loc: node.loc,
    };
  }

  // Reduction ops: (sum x [:axis k] [:keepdim bool]), (mean x [:axis k] [:keepdim bool])
  if (REDUCE_OPS.has(op as TensorReduceOp)) {
    return checkReduceExpr(node, op as TensorReduceOp, env, report);
  }

  // (reshape x [d0 d1 ...])
  if (op === "reshape") {
    if (node.items.length !== 3) {
      report(node, "arity", `reshape expects 2 arguments (tensor and target shape); got ${node.items.length - 1}.`);
      return undefined;
    }
    const input = checkTensorExpr(node.items[1]!, env, report);
    if (!input) return undefined;
    const rawTarget = parseShapeVector(node.items[2]!, true, report);
    if (!rawTarget) return undefined;

    const resolved = resolveReshape(input.type.shape, rawTarget);
    if (!resolved) {
      report(
        node.items[2]!,
        "reshape-incompatible",
        `Cannot reshape ${formatShape(input.type.shape)} to ${formatShape(rawTarget as readonly TensorDim[])}: element counts are not statically compatible.`,
      );
      return undefined;
    }
    return {
      _tag: "Reshape",
      input,
      targetShape: resolved,
      type: { shape: resolved, dtype: input.type.dtype },
      loc: node.loc,
    };
  }

  // (transpose x) or (transpose x dim0 dim1)
  if (op === "transpose") {
    if (node.items.length !== 2 && node.items.length !== 4) {
      report(node, "arity", "transpose expects (transpose x) or (transpose x dim0 dim1).");
      return undefined;
    }
    const input = checkTensorExpr(node.items[1]!, env, report);
    if (!input) return undefined;
    const rank = input.type.shape.length;
    if (rank < 2) {
      report(
        node,
        "transpose-rank",
        `transpose requires rank >= 2; got shape ${formatShape(input.type.shape)}.`,
      );
      return undefined;
    }

    let dim0 = rank - 2;
    let dim1 = rank - 1;
    if (node.items.length === 4) {
      const d0Node = node.items[2]!;
      const d1Node = node.items[3]!;
      if (d0Node._tag !== "Num" || d0Node.numericKind === "float") {
        report(d0Node, "invalid-axis", "transpose axis must be an integer.");
        return undefined;
      }
      if (d1Node._tag !== "Num" || d1Node.numericKind === "float") {
        report(d1Node, "invalid-axis", "transpose axis must be an integer.");
        return undefined;
      }
      const norm0 = normalizeAxis(d0Node.value, rank);
      if (norm0 === undefined) {
        report(d0Node, "axis-out-of-bounds", `Axis ${d0Node.value} is out of bounds for rank ${rank}.`);
        return undefined;
      }
      const norm1 = normalizeAxis(d1Node.value, rank);
      if (norm1 === undefined) {
        report(d1Node, "axis-out-of-bounds", `Axis ${d1Node.value} is out of bounds for rank ${rank}.`);
        return undefined;
      }
      dim0 = norm0;
      dim1 = norm1;
    }

    const outShape = [...input.type.shape];
    const tmp = outShape[dim0]!;
    outShape[dim0] = outShape[dim1]!;
    outShape[dim1] = tmp;

    return {
      _tag: "Transpose",
      input,
      dim0,
      dim1,
      type: { shape: outShape, dtype: input.type.dtype },
      loc: node.loc,
    };
  }

  report(node.items[0]!, "unknown-op", `Unknown tensor operator "${op}".`);
  return undefined;
}

function checkConstExpr(node: SExpr & { readonly _tag: "List" }, report: ReportFn): CheckedTensorExpr | undefined {
  if (node.items.length !== 2 && node.items.length !== 4) {
    report(node, "arity", "Write const as (const value) or (const value :dtype :f32).");
    return undefined;
  }
  let dtype: TensorDtype = "f32";
  if (node.items.length === 4) {
    if (name(node.items[2]) !== ":dtype") {
      report(node.items[2]!, "const-option", 'const only accepts the :dtype option, e.g. (const [1 2] :dtype :i32).');
      return undefined;
    }
    const parsedDtype = parseDtype(node.items[3]!, report);
    if (!parsedDtype) return undefined;
    dtype = parsedDtype;
  }

  const parsedLiteral = parseConstLiteral(node.items[1]!, report);
  if (!parsedLiteral) return undefined;

  return {
    _tag: "Const",
    value: parsedLiteral.value,
    flatData: parsedLiteral.flatData,
    type: { shape: parsedLiteral.shape, dtype },
    loc: node.loc,
  };
}

function parseConstLiteral(
  node: SExpr,
  report: ReportFn,
): { readonly value: NestedNumberArray; readonly flatData: readonly number[]; readonly shape: readonly number[] } | undefined {
  if (node._tag === "Num") {
    return { value: node.value, flatData: [node.value], shape: [] };
  }
  if (node._tag !== "Vector") {
    report(node, "const-value", "const value must be a number or nested vector of numbers.");
    return undefined;
  }
  if (node.items.length === 0) {
    report(node, "const-empty", "const tensor vectors must be non-empty.");
    return undefined;
  }

  const children: NestedNumberArray[] = [];
  const flatData: number[] = [];
  let expectedChildShape: readonly number[] | undefined;

  for (const item of node.items) {
    const child = parseConstLiteral(item, report);
    if (!child) return undefined;
    if (expectedChildShape === undefined) {
      expectedChildShape = child.shape;
    } else if (
      child.shape.length !== expectedChildShape.length ||
      child.shape.some((d, i) => d !== expectedChildShape![i])
    ) {
      report(
        item,
        "const-ragged",
        `Ragged const tensor: expected sub-tensor shape ${formatShape(expectedChildShape)}, got ${formatShape(child.shape)}.`,
      );
      return undefined;
    }
    children.push(child.value);
    flatData.push(...child.flatData);
  }

  return {
    value: children,
    flatData,
    shape: [node.items.length, ...(expectedChildShape ?? [])],
  };
}

function checkReduceExpr(
  node: SExpr & { readonly _tag: "List" },
  op: TensorReduceOp,
  env: ReadonlyMap<string, TensorType>,
  report: ReportFn,
): CheckedTensorExpr | undefined {
  if (node.items.length < 2 || (node.items.length - 2) % 2 !== 0) {
    report(node, "arity", `Write ${op} as (${op} x) or (${op} x :axis k [:keepdim true|false]).`);
    return undefined;
  }

  const input = checkTensorExpr(node.items[1]!, env, report);
  if (!input) return undefined;

  if (op === "mean" && !FLOAT_DTYPES.has(input.type.dtype)) {
    report(
      node,
      "dtype-unsupported",
      `mean requires a floating-point dtype (:f32, :f64, :bf16); got :${input.type.dtype}.`,
    );
    return undefined;
  }

  let axisNode: SExpr | undefined;
  let axisValue: number | undefined;
  let keepdim = false;

  for (let i = 2; i < node.items.length; i += 2) {
    const optKey = name(node.items[i]);
    const optVal = node.items[i + 1]!;
    if (optKey === ":axis") {
      if (optVal._tag !== "Num" || optVal.numericKind === "float" || !Number.isSafeInteger(optVal.value)) {
        report(optVal, "invalid-axis", ":axis must be an integer.");
        return undefined;
      }
      axisNode = optVal;
      axisValue = optVal.value;
    } else if (optKey === ":keepdim") {
      if (optVal._tag !== "Bool") {
        report(optVal, "invalid-keepdim", ":keepdim must be true or false.");
        return undefined;
      }
      keepdim = optVal.value;
    } else {
      report(node.items[i]!, "reduce-option", `Unknown ${op} option "${optKey ?? node.items[i]!._tag}"; expected :axis or :keepdim.`);
      return undefined;
    }
  }

  const inShape = input.type.shape;
  let normalizedAxis: number | undefined;
  let outShape: readonly TensorDim[];

  if (axisValue === undefined) {
    outShape = keepdim ? inShape.map(() => 1) : [];
  } else {
    normalizedAxis = normalizeAxis(axisValue, inShape.length);
    if (normalizedAxis === undefined) {
      report(
        axisNode!,
        "axis-out-of-bounds",
        `Axis ${axisValue} is out of bounds for shape ${formatShape(inShape)} (rank ${inShape.length}).`,
      );
      return undefined;
    }
    outShape = keepdim
      ? inShape.map((d, i) => (i === normalizedAxis ? 1 : d))
      : inShape.filter((_, i) => i !== normalizedAxis);
  }

  return {
    _tag: "Reduce",
    op,
    input,
    axis: normalizedAxis,
    keepdim,
    type: { shape: outShape, dtype: input.type.dtype },
    loc: node.loc,
  };
}

// =============================================================================
// Pure Small-Tensor Reference Evaluator (Nested JS Number Arrays)
// =============================================================================

interface FlatTensor {
  readonly shape: readonly number[];
  readonly dtype: TensorDtype;
  readonly data: readonly number[];
}

function flattenNestedArray(value: NestedNumberArray, path: string): { readonly shape: readonly number[]; readonly data: readonly number[] } {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`Input ${path} contains non-finite number ${value}.`);
    }
    return { shape: [], data: [value] };
  }
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`Input ${path} must be a number or non-empty nested array of numbers.`);
  }

  const flat: number[] = [];
  let childShape: readonly number[] | undefined;
  for (let i = 0; i < value.length; i++) {
    const child = flattenNestedArray(value[i]!, `${path}[${i}]`);
    if (childShape === undefined) {
      childShape = child.shape;
    } else if (
      child.shape.length !== childShape.length ||
      child.shape.some((d, idx) => d !== childShape![idx])
    ) {
      throw new Error(
        `Input ${path} is ragged at index ${i}: expected shape ${formatShape(childShape)}, got ${formatShape(child.shape)}.`,
      );
    }
    for (const n of child.data) flat.push(n);
  }
  return { shape: [value.length, ...(childShape ?? [])], data: flat };
}

function unflattenToNestedArray(data: readonly number[], shape: readonly number[]): NestedNumberArray {
  if (shape.length === 0) return data[0]!;
  let offset = 0;
  const build = (dimIndex: number): NestedNumberArray => {
    const size = shape[dimIndex]!;
    if (dimIndex === shape.length - 1) {
      const slice = data.slice(offset, offset + size);
      offset += size;
      return slice;
    }
    const arr: NestedNumberArray[] = new Array(size);
    for (let i = 0; i < size; i++) {
      arr[i] = build(dimIndex + 1);
    }
    return arr;
  };
  return build(0);
}

function computeStrides(shape: readonly number[]): readonly number[] {
  const strides = new Array<number>(shape.length);
  let stride = 1;
  for (let i = shape.length - 1; i >= 0; i--) {
    strides[i] = stride;
    stride *= shape[i]!;
  }
  return strides;
}

function castDtype(value: number, dtype: TensorDtype): number {
  return dtype === "i32" ? Math.trunc(value) : value;
}

function evalBroadcastBinary(
  left: FlatTensor,
  right: FlatTensor,
  op: (a: number, b: number) => number,
): FlatTensor {
  const outShape = broadcastShapes(left.shape, right.shape) as readonly number[] | undefined;
  if (!outShape) {
    throw new Error(`Runtime broadcast mismatch: ${formatShape(left.shape)} vs ${formatShape(right.shape)}.`);
  }
  const total = outShape.reduce((acc, d) => acc * d, 1);
  const outRank = outShape.length;
  const outStrides = computeStrides(outShape);
  const leftStrides = computeStrides(left.shape);
  const rightStrides = computeStrides(right.shape);
  const leftOffset = outRank - left.shape.length;
  const rightOffset = outRank - right.shape.length;

  const data = new Array<number>(total);
  for (let idx = 0; idx < total; idx++) {
    let rem = idx;
    let lIdx = 0;
    let rIdx = 0;
    for (let d = 0; d < outRank; d++) {
      const coord = Math.floor(rem / outStrides[d]!);
      rem %= outStrides[d]!;
      const ld = d - leftOffset;
      if (ld >= 0 && left.shape[ld]! > 1) {
        lIdx += coord * leftStrides[ld]!;
      }
      const rd = d - rightOffset;
      if (rd >= 0 && right.shape[rd]! > 1) {
        rIdx += coord * rightStrides[rd]!;
      }
    }
    data[idx] = castDtype(op(left.data[lIdx]!, right.data[rIdx]!), left.dtype);
  }
  return { shape: outShape, dtype: left.dtype, data };
}

function evalMatmul(left: FlatTensor, right: FlatTensor): FlatTensor {
  const aShape = left.shape;
  const bShape = right.shape;

  // Normalize 1D operands to 2D, run batched matmul, then squeeze added dims.
  const squeezeLeft = aShape.length === 1;
  const squeezeRight = bShape.length === 1;
  const aNorm = squeezeLeft ? [1, aShape[0]!] : aShape;
  const bNorm = squeezeRight ? [bShape[0]!, 1] : bShape;

  const m = aNorm[aNorm.length - 2]!;
  const k = aNorm[aNorm.length - 1]!;
  const kB = bNorm[bNorm.length - 2]!;
  const n = bNorm[bNorm.length - 1]!;
  if (k !== kB) {
    throw new Error(`Runtime matmul inner dim mismatch: ${k} vs ${kB}.`);
  }

  const batchA = aNorm.slice(0, -2);
  const batchB = bNorm.slice(0, -2);
  const batchOut = broadcastShapes(batchA, batchB) as readonly number[] | undefined;
  if (!batchOut) {
    throw new Error(`Runtime matmul batch broadcast mismatch: ${formatShape(batchA)} vs ${formatShape(batchB)}.`);
  }

  const batchSize = batchOut.reduce((acc, d) => acc * d, 1);
  const batchStrides = computeStrides(batchOut);
  const aBatchStrides = computeStrides(batchA);
  const bBatchStrides = computeStrides(batchB);
  const aBatchOffset = batchOut.length - batchA.length;
  const bBatchOffset = batchOut.length - batchB.length;
  const aMatSize = m * k;
  const bMatSize = k * n;
  const outMatSize = m * n;
  const data = new Array<number>(batchSize * outMatSize);

  for (let bIdx = 0; bIdx < batchSize; bIdx++) {
    let rem = bIdx;
    let aBatch = 0;
    let bBatch = 0;
    for (let d = 0; d < batchOut.length; d++) {
      const coord = Math.floor(rem / batchStrides[d]!);
      rem %= batchStrides[d]!;
      const ad = d - aBatchOffset;
      if (ad >= 0 && batchA[ad]! > 1) aBatch += coord * aBatchStrides[ad]!;
      const bd = d - bBatchOffset;
      if (bd >= 0 && batchB[bd]! > 1) bBatch += coord * bBatchStrides[bd]!;
    }

    const aBase = aBatch * aMatSize;
    const bBase = bBatch * bMatSize;
    const oBase = bIdx * outMatSize;

    for (let i = 0; i < m; i++) {
      for (let j = 0; j < n; j++) {
        let sum = 0;
        for (let p = 0; p < k; p++) {
          sum += left.data[aBase + i * k + p]! * right.data[bBase + p * n + j]!;
        }
        data[oBase + i * n + j] = castDtype(sum, left.dtype);
      }
    }
  }

  let finalShape: number[] = [...batchOut, m, n];
  if (squeezeLeft && squeezeRight) {
    finalShape = [];
  } else if (squeezeLeft) {
    finalShape = [...batchOut, n];
  } else if (squeezeRight) {
    finalShape = [...batchOut, m];
  }

  return { shape: finalShape, dtype: left.dtype, data };
}

function evalReduce(
  input: FlatTensor,
  op: TensorReduceOp,
  axis: number | undefined,
  keepdim: boolean,
): FlatTensor {
  if (axis === undefined) {
    let total = 0;
    for (const v of input.data) total += v;
    const val = op === "mean" ? total / input.data.length : total;
    const outShape = keepdim ? input.shape.map(() => 1) : [];
    return { shape: outShape, dtype: input.dtype, data: [castDtype(val, input.dtype)] };
  }

  const axisSize = input.shape[axis]!;
  const outShape = keepdim
    ? input.shape.map((d, i) => (i === axis ? 1 : d))
    : input.shape.filter((_, i) => i !== axis);
  const outTotal = outShape.reduce((acc, d) => acc * d, 1);
  const outData = new Array<number>(outTotal).fill(0);

  const inStrides = computeStrides(input.shape);
  const outStrides = computeStrides(outShape);

  for (let idx = 0; idx < input.data.length; idx++) {
    let rem = idx;
    let outIdx = 0;
    let outDim = 0;
    for (let d = 0; d < input.shape.length; d++) {
      const coord = Math.floor(rem / inStrides[d]!);
      rem %= inStrides[d]!;
      if (d === axis) {
        if (keepdim) outDim++;
      } else {
        outIdx += coord * outStrides[outDim]!;
        outDim++;
      }
    }
    outData[outIdx] = outData[outIdx]! + input.data[idx]!;
  }

  if (op === "mean") {
    for (let i = 0; i < outData.length; i++) {
      outData[i] = outData[i]! / axisSize;
    }
  } else if (input.dtype === "i32") {
    for (let i = 0; i < outData.length; i++) {
      outData[i] = Math.trunc(outData[i]!);
    }
  }

  return { shape: outShape, dtype: input.dtype, data: outData };
}

function evalTranspose(input: FlatTensor, dim0: number, dim1: number): FlatTensor {
  const outShape = [...input.shape];
  const tmp = outShape[dim0]!;
  outShape[dim0] = outShape[dim1]!;
  outShape[dim1] = tmp;

  const inStrides = computeStrides(input.shape);
  const outStrides = computeStrides(outShape);
  const outData = new Array<number>(input.data.length);

  for (let idx = 0; idx < input.data.length; idx++) {
    let rem = idx;
    const coords = new Array<number>(input.shape.length);
    for (let d = 0; d < input.shape.length; d++) {
      coords[d] = Math.floor(rem / inStrides[d]!);
      rem %= inStrides[d]!;
    }
    const cTmp = coords[dim0]!;
    coords[dim0] = coords[dim1]!;
    coords[dim1] = cTmp;

    let outIdx = 0;
    for (let d = 0; d < outShape.length; d++) {
      outIdx += coords[d]! * outStrides[d]!;
    }
    outData[outIdx] = input.data[idx]!;
  }

  return { shape: outShape, dtype: input.dtype, data: outData };
}

/** Pure JS reference evaluator over nested number arrays. Zero native dependencies. */
export function evaluateTensorFn(
  fn: CheckedTensorFn,
  inputs: Readonly<Record<string, NestedNumberArray>>,
): EvaluatedTensor {
  const symDims = new Map<string, number>();
  const env = new Map<string, FlatTensor>();

  for (const spec of fn.inputs) {
    if (!Object.hasOwn(inputs, spec.name)) {
      throw new Error(`Missing required tensor input "${spec.name}" for ${fn.name}.`);
    }
    const flat = flattenNestedArray(inputs[spec.name]!, spec.name);
    if (flat.shape.length !== spec.type.shape.length) {
      throw new Error(
        `Input "${spec.name}" rank mismatch: expected ${formatShape(spec.type.shape)}, got ${formatShape(flat.shape)}.`,
      );
    }
    for (let i = 0; i < spec.type.shape.length; i++) {
      const expected = spec.type.shape[i]!;
      const actual = flat.shape[i]!;
      if (typeof expected === "number") {
        if (actual !== expected) {
          throw new Error(
            `Input "${spec.name}" dimension ${i} mismatch: expected ${expected}, got ${actual}.`,
          );
        }
      } else {
        const bound = symDims.get(expected);
        if (bound === undefined) {
          symDims.set(expected, actual);
        } else if (bound !== actual) {
          throw new Error(
            `Symbolic dimension :${expected} mismatch on input "${spec.name}" axis ${i}: previously bound to ${bound}, got ${actual}.`,
          );
        }
      }
    }
    env.set(spec.name, {
      shape: flat.shape,
      dtype: spec.type.dtype,
      data: flat.data.map((v) => castDtype(v, spec.type.dtype)),
    });
  }

  const evalExpr = (expr: CheckedTensorExpr, scope: ReadonlyMap<string, FlatTensor>): FlatTensor => {
    switch (expr._tag) {
      case "Var": {
        const val = scope.get(expr.name);
        if (!val) throw new Error(`Runtime unbound tensor "${expr.name}".`);
        return val;
      }
      case "Const": {
        return {
          shape: expr.type.shape as readonly number[],
          dtype: expr.type.dtype,
          data: expr.flatData.map((v) => castDtype(v, expr.type.dtype)),
        };
      }
      case "Let": {
        const local = new Map(scope);
        for (const binding of expr.bindings) {
          local.set(binding.name, evalExpr(binding.value, local));
        }
        return evalExpr(expr.body, local);
      }
      case "Binary": {
        const left = evalExpr(expr.left, scope);
        const right = evalExpr(expr.right, scope);
        switch (expr.op) {
          case "matmul":
            return evalMatmul(left, right);
          case "add":
            return evalBroadcastBinary(left, right, (a, b) => a + b);
          case "sub":
            return evalBroadcastBinary(left, right, (a, b) => a - b);
          case "mul":
            return evalBroadcastBinary(left, right, (a, b) => a * b);
          case "div":
            return evalBroadcastBinary(left, right, (a, b) => a / b);
        }
      }
      case "Unary": {
        const input = evalExpr(expr.input, scope);
        const data = input.data.map((v) => {
          switch (expr.op) {
            case "relu":
              return v > 0 ? v : 0;
            case "neg":
              return castDtype(-v, input.dtype);
            case "exp":
              return Math.exp(v);
            case "log":
              return Math.log(v);
          }
        });
        return { shape: input.shape, dtype: input.dtype, data };
      }
      case "Reduce": {
        const input = evalExpr(expr.input, scope);
        return evalReduce(input, expr.op, expr.axis, expr.keepdim);
      }
      case "Reshape": {
        const input = evalExpr(expr.input, scope);
        const concreteShape = expr.targetShape.map((d) => {
          if (typeof d === "number") return d;
          const resolved = symDims.get(d);
          if (resolved === undefined) {
            throw new Error(`Unresolved symbolic dimension :${d} during reshape.`);
          }
          return resolved;
        });
        return { shape: concreteShape, dtype: input.dtype, data: input.data };
      }
      case "Transpose": {
        const input = evalExpr(expr.input, scope);
        return evalTranspose(input, expr.dim0, expr.dim1);
      }
    }
  };

  const out = evalExpr(fn.body, env);
  return {
    shape: out.shape,
    dtype: out.dtype,
    value: unflattenToNestedArray(out.data, out.shape),
  };
}

// =============================================================================
// Effect 4 TypeScript Codegen targeting @effect-torch/core
// =============================================================================

function emitEffectTorchModule(functions: readonly CheckedTensorFn[], report: ReportFn): string {
  const lines: string[] = [
    'import { Effect } from "effect";',
    'import { Runtime, Tensor } from "@effect-torch/core";',
    "",
  ];

  const reserved = new Set(["Effect", "Runtime", "Tensor"]);
  const usedExports = new Set<string>(reserved);

  for (const fn of functions) {
    const pascal = typeName(fn.name);
    const camel = camelIdentifier(fn.name);
    const inputsInterface = `${pascal}Inputs`;
    const computeName = `compute${pascal}`;

    for (const exportName of [inputsInterface, camel, computeName]) {
      if (usedExports.has(exportName)) {
        report(fn.loc, "name-collision", `Generated export name "${exportName}" is already in use.`);
      }
      usedExports.add(exportName);
    }

    // Map each symbolic dim to an input tensor shape expression so reshape can reference it.
    const symDimSources = new Map<string, string>();
    for (const input of fn.inputs) {
      input.type.shape.forEach((dim, axis) => {
        if (typeof dim === "string" && !symDimSources.has(dim)) {
          symDimSources.set(dim, `${propertyAccess("inputs", input.name)}.shape[${axis}]`);
        }
      });
    }

    lines.push(`export interface ${inputsInterface} {`);
    for (const input of fn.inputs) {
      lines.push(`  /** shape: ${formatShape(input.type.shape)}, dtype: ${input.type.dtype} */`);
      lines.push(`  readonly ${propertyName(input.name)}: Tensor.Lazy;`);
    }
    lines.push("}");
    lines.push("");

    const bodyLines: string[] = [];
    let tempIndex = 0;
    const usedLocals = new Set<string>(["inputs"]);
    const nextTemp = () => {
      let candidate = `_t${tempIndex++}`;
      while (usedLocals.has(candidate)) candidate = `_t${tempIndex++}`;
      usedLocals.add(candidate);
      return candidate;
    };

    const emitExpr = (expr: CheckedTensorExpr, scope: ReadonlyMap<string, string>): string => {
      switch (expr._tag) {
        case "Var":
          return scope.get(expr.name) ?? propertyAccess("inputs", expr.name);
        case "Const": {
          const tmp = nextTemp();
          if (expr.type.shape.length === 0) {
            bodyLines.push(
              `    const ${tmp} = yield* Tensor.scalar(${JSON.stringify(expr.value)}, { dtype: ${JSON.stringify(expr.type.dtype)} });`,
            );
          } else {
            bodyLines.push(
              `    const ${tmp} = yield* Tensor.fromArray(${JSON.stringify(expr.value)}, { shape: ${JSON.stringify(expr.type.shape)}, dtype: ${JSON.stringify(expr.type.dtype)} });`,
            );
          }
          return tmp;
        }
        case "Let": {
          const local = new Map(scope);
          for (const binding of expr.bindings) {
            const rhs = emitExpr(binding.value, local);
            const base = camelIdentifier(binding.name);
            let safeName = base;
            while (usedLocals.has(safeName)) safeName = `${base}_${tempIndex++}`;
            usedLocals.add(safeName);
            bodyLines.push(`    const ${safeName} = ${rhs};`);
            local.set(binding.name, safeName);
          }
          return emitExpr(expr.body, local);
        }
        case "Binary": {
          const left = emitExpr(expr.left, scope);
          const right = emitExpr(expr.right, scope);
          const tmp = nextTemp();
          bodyLines.push(`    const ${tmp} = yield* Tensor.${expr.op}(${left}, ${right});`);
          return tmp;
        }
        case "Unary": {
          const input = emitExpr(expr.input, scope);
          const tmp = nextTemp();
          bodyLines.push(`    const ${tmp} = yield* Tensor.${expr.op}(${input});`);
          return tmp;
        }
        case "Reduce": {
          const input = emitExpr(expr.input, scope);
          const tmp = nextTemp();
          if (expr.axis === undefined && !expr.keepdim) {
            bodyLines.push(`    const ${tmp} = yield* Tensor.${expr.op}(${input});`);
          } else {
            const opts: string[] = [];
            if (expr.axis !== undefined) opts.push(`axis: ${expr.axis}`);
            if (expr.keepdim) opts.push("keepdim: true");
            bodyLines.push(`    const ${tmp} = yield* Tensor.${expr.op}(${input}, { ${opts.join(", ")} });`);
          }
          return tmp;
        }
        case "Reshape": {
          const input = emitExpr(expr.input, scope);
          const tmp = nextTemp();
          const shapeElems = expr.targetShape.map((d) =>
            typeof d === "number" ? String(d) : (symDimSources.get(d) ?? "-1"),
          );
          bodyLines.push(`    const ${tmp} = yield* Tensor.reshape(${input}, [${shapeElems.join(", ")}]);`);
          return tmp;
        }
        case "Transpose": {
          const input = emitExpr(expr.input, scope);
          const tmp = nextTemp();
          bodyLines.push(`    const ${tmp} = yield* Tensor.transpose(${input}, ${expr.dim0}, ${expr.dim1});`);
          return tmp;
        }
      }
    };

    const initialScope = new Map<string, string>();
    for (const input of fn.inputs) {
      initialScope.set(input.name, propertyAccess("inputs", input.name));
    }
    const resultVar = emitExpr(fn.body, initialScope);

    lines.push(`/** Output shape: ${formatShape(fn.outputType.shape)}, dtype: ${fn.outputType.dtype} */`);
    lines.push(
      `export const ${camel} = (inputs: ${inputsInterface}): Effect.Effect<Tensor.Lazy, never, Runtime.Runtime> =>`,
    );
    lines.push("  Effect.gen(function* () {");
    lines.push(...bodyLines);
    lines.push(`    return ${resultVar};`);
    lines.push("  });");
    lines.push("");

    lines.push(
      `export const ${computeName} = (inputs: ${inputsInterface}): Effect.Effect<Tensor.Tensor, never, Runtime.Runtime> =>`,
    );
    lines.push("  Effect.gen(function* () {");
    lines.push(`    const graph = yield* ${camel}(inputs);`);
    lines.push("    return yield* Tensor.compute(graph);");
    lines.push("  });");
    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}
