import { numericDatum } from "../evaluator/types.js";
import { KKeyword, mapKey, quotedDatum } from "../evaluator/types.js";
/**
 * Core compilation — recursive descent dispatch for SExpr → bytecode.
 */

import { runtimeTypeDefinitions } from "../surface/core.js";
import { ArityError, KernelTypeError } from "../diagnostic/errors.js";
import type { SExpr } from "../reader/index.js";
import type { SourceTrace } from "../evaluator/source-trace.js";
import { sourceTraceOf } from "../evaluator/source-trace.js";
import { KBuiltin } from "../evaluator/types.js";
import { Op, type Chunk, emit, emitU8, emitU16, addConstant } from "./opcodes.js";
import type { CompileScope, GlobalRegistry, BuiltinRegistry, CompileContext } from "./scope.js";
import {
  compileFn,
  compileLet,
  compileIf,
  compileDo,
  compileMatch,
  compileDef,
} from "./compile-forms.js";
import { compileInstance } from "./compile-effects.js";
import { compileQuasiquote } from "./compile-quasiquote.js";

// ---------------------------------------------------------------------------
// CompileFn callback type
// ---------------------------------------------------------------------------

export type CompileFn = (
  expr: SExpr,
  chunk: Chunk,
  scope: CompileScope,
  globals: GlobalRegistry,
  builtins: BuiltinRegistry,
  ctx: CompileContext,
  tail: boolean,
  isLast: boolean,
) => void;

// ---------------------------------------------------------------------------
// Inlinable arithmetic — 2-arg calls that can be a single opcode
// ---------------------------------------------------------------------------

const INLINE_BINARY: Record<string, Op> = {
  "+": Op.ADD,
  "-": Op.SUB,
  "*": Op.MUL,
  "/": Op.DIV,
  mod: Op.MOD,
  "=": Op.EQ,
  "<": Op.LT,
  ">": Op.GT,
  "<=": Op.LTE,
  ">=": Op.GTE,
};

// ---------------------------------------------------------------------------
// Core compilation — recursive descent
// ---------------------------------------------------------------------------

export function compileSExpr(
  expr: SExpr,
  chunk: Chunk,
  scope: CompileScope,
  globals: GlobalRegistry,
  builtins: BuiltinRegistry,
  context: CompileContext,
  isTailPos: boolean,
  isLast: boolean,
): void {
  const targets = context.observer?.targetsOf(expr);
  if (!targets || targets.length === 0) {
    compileUnobserved(expr, chunk, scope, globals, builtins, context, isTailPos, isLast);
    return;
  }
  // An observed expression leaves tail position so its value returns here.
  compileUnobserved(expr, chunk, scope, globals, builtins, context, false, isLast);
  const trace = traceOf(expr);
  for (const target of targets) {
    emit(chunk, Op.OBSERVE, trace);
    emitU16(chunk, target, trace);
  }
}

function compileUnobserved(
  expr: SExpr,
  chunk: Chunk,
  scope: CompileScope,
  globals: GlobalRegistry,
  builtins: BuiltinRegistry,
  context: CompileContext,
  isTailPos: boolean,
  _isLast: boolean,
): void {
  const trace = traceOf(expr);

  switch (expr._tag) {
    case "Num": {
      const idx = addConstant(chunk, numericDatum(expr));
      emit(chunk, Op.CONST, trace);
      emitU16(chunk, idx, trace);
      return;
    }

    case "Str": {
      const idx = addConstant(chunk, expr.value);
      emit(chunk, Op.CONST, trace);
      emitU16(chunk, idx, trace);
      return;
    }

    case "Bool":
      emit(chunk, expr.value ? Op.TRUE : Op.FALSE, trace);
      return;

    case "Sym":
      compileSymbol(expr.name, chunk, scope, globals, builtins, context, trace);
      return;

    case "Vector":
      for (const item of expr.items) {
        compileSExpr(item, chunk, scope, globals, builtins, context, false, false);
      }
      emit(chunk, Op.MAKE_LIST, trace);
      emitU16(chunk, expr.items.length, trace);
      return;

    case "Map":
      for (const [k, v] of expr.pairs) {
        compileSExpr(k, chunk, scope, globals, builtins, context, false, false);
        compileSExpr(v, chunk, scope, globals, builtins, context, false, false);
      }
      emit(chunk, Op.MAKE_MAP, trace);
      emitU16(chunk, expr.pairs.length, trace);
      return;

    case "List":
      compileList(expr.items, chunk, scope, globals, builtins, context, isTailPos, trace);
      return;

    case "Set":
    case "Error":
      // Rejected by assertRuntimeCompilable before bytecode emission.
      emit(chunk, Op.NIL, trace);
      return;
  }
}

// ---------------------------------------------------------------------------
// Symbol compilation
// ---------------------------------------------------------------------------

function compileSymbol(
  name: string,
  chunk: Chunk,
  scope: CompileScope,
  globals: GlobalRegistry,
  builtins: BuiltinRegistry,
  context: CompileContext,
  trace: SourceTrace,
): void {
  if (name.startsWith("?")) {
    emit(chunk, Op.LOAD_GLOBAL, trace);
    emitU16(chunk, globals.resolve(name), trace);
    return;
  }
  // Keywords are self-evaluating strings
  if (name.startsWith(":")) {
    const idx = addConstant(chunk, KKeyword(name));
    emit(chunk, Op.CONST, trace);
    emitU16(chunk, idx, trace);
    return;
  }

  // nil literal
  if (name === "nil") {
    emit(chunk, Op.NIL, trace);
    return;
  }

  // true/false
  if (name === "true") {
    emit(chunk, Op.TRUE, trace);
    return;
  }
  if (name === "false") {
    emit(chunk, Op.FALSE, trace);
    return;
  }

  // Local variable
  const local = scope.resolveLocal(name);
  if (local !== -1) {
    emit(chunk, Op.LOAD_LOCAL, trace);
    emitU8(chunk, local, trace);
    return;
  }

  // Upvalue (captured from enclosing scope)
  const upvalue = scope.resolveUpvalue(name);
  if (upvalue !== -1) {
    emit(chunk, Op.LOAD_UPVALUE, trace);
    emitU8(chunk, upvalue, trace);
    return;
  }

  if (globals.has(name) || context.env?.has(name)) {
    const globalIdx = globals.resolve(name);
    emit(chunk, Op.LOAD_GLOBAL, trace);
    emitU16(chunk, globalIdx, trace);
    return;
  }

  if (name==="None" || name==="Option.None") {
    emit(chunk,Op.CONST,trace);
    emitU16(chunk,addConstant(chunk,new Map([[":_tag","None"]])),trace);
    return;
  }
  if (builtins.resolve(name) !== -1) {
    const idx = addConstant(chunk, KBuiltin(name));
    emit(chunk, Op.CONST, trace);
    emitU16(chunk, idx, trace);
    return;
  }

  // Global variable
  const globalIdx = globals.resolve(name);
  emit(chunk, Op.LOAD_GLOBAL, trace);
  emitU16(chunk, globalIdx, trace);
}

// ---------------------------------------------------------------------------
// List compilation (special forms + function calls)
// ---------------------------------------------------------------------------

function compileList(
  items: readonly SExpr[],
  chunk: Chunk,
  scope: CompileScope,
  globals: GlobalRegistry,
  builtins: BuiltinRegistry,
  context: CompileContext,
  isTailPos: boolean,
  trace: SourceTrace,
): void {
  if (items.length === 0) {
    // Empty list → empty vector
    emit(chunk, Op.MAKE_LIST, trace);
    emitU16(chunk, 0, trace);
    return;
  }

  const head = items[0]!;

  // Check for special forms
  if (head._tag === "Sym") {
    switch (head.name) {
      case "fn":
        compileFn(items, chunk, scope, globals, builtins, context, trace, compileSExpr);
        return;

      case "let":
        compileLet(items, chunk, scope, globals, builtins, context, isTailPos, trace, compileSExpr);
        return;

      case "if":
        compileIf(items, chunk, scope, globals, builtins, context, isTailPos, trace, compileSExpr);
        return;

      case "do":
        compileDo(items, chunk, scope, globals, builtins, context, isTailPos, trace, compileSExpr);
        return;

      case "match":
        compileMatch(
          items,
          chunk,
          scope,
          globals,
          builtins,
          context,
          isTailPos,
          trace,
          compileSExpr,
        );
        return;

      case "variant": {
        if (items.length < 2 || items.length > 3) {
          throw new ArityError({ name: "variant", expected: "1-2", got: items.length - 1, ...trace });
        }
        const tagExpr = items[1]!;
        if (tagExpr._tag !== "Sym" || !tagExpr.name.startsWith(":") || tagExpr.name.length < 2) {
          throw new KernelTypeError({
            message: "variant tag must be a keyword literal such as :NotFound or :Ok",
            expected: "keyword",
            got: tagExpr._tag === "Sym" ? tagExpr.name : tagExpr._tag,
            loc: tagExpr.loc,
          });
        }
        const tag = tagExpr.name.slice(1);
        emit(chunk, Op.CONST, trace);
        emitU16(chunk, addConstant(chunk, KKeyword(":_tag")), trace);
        emit(chunk, Op.CONST, trace);
        emitU16(chunk, addConstant(chunk, tag), trace);
        if (items.length === 3) {
          emit(chunk, Op.CONST, trace);
          emitU16(chunk, addConstant(chunk, KKeyword(":value")), trace);
          compileSExpr(items[2]!, chunk, scope, globals, builtins, context, false, false);
          emit(chunk, Op.MAKE_MAP, trace);
          emitU16(chunk, 2, trace);
        } else {
          emit(chunk, Op.MAKE_MAP, trace);
          emitU16(chunk, 1, trace);
        }
        return;
      }

      case "define":
        compileDef(items, chunk, scope, globals, builtins, context, trace, compileSExpr);
        return;

      case "__record-type":
      case "__type-alias":
      case "__sum-type": {
        const defs = runtimeTypeDefinitions({ _tag: "List", items, loc: trace.loc }) ?? [];
        for (const def of defs) {
          compileSExpr(def, chunk, scope, globals, builtins, context, false, false);
          emit(chunk, Op.POP, trace);
        }
        emit(chunk, Op.NIL, trace);
        return;
      }
      case ":":
        if (items[1]) compileSExpr(items[1],chunk,scope,globals,builtins,context,isTailPos,false);
        else emit(chunk,Op.NIL,trace);
        return;
      case "quote": {
        if (items.length !== 2) throw new Error("quote expects one datum");
        emit(chunk, Op.CONST, trace);
        emitU16(chunk, addConstant(chunk, quotedDatum(items[1]!)), trace);
        return;
      }
      case "__typeclass":
        emit(chunk, Op.NIL, trace);
        return;

      case "instance":
        compileInstance(items, chunk, scope, globals, builtins, context, trace, compileSExpr);
        return;

      case "quasiquote":
        compileQuasiquote(items, chunk, scope, globals, builtins, context, trace, compileSExpr);
        return;

      case "__float":
        if (items.length !== 2) {
          throw new ArityError({ name: "__float", expected: 1, got: items.length - 1, ...trace });
        }
        compileSExpr(items[1]!, chunk, scope, globals, builtins, context, false, false);
        emit(chunk, Op.TO_FLOAT, trace);
        return;
    }

    const headHasExplicitBinding =
      scope.resolveLocal(head.name) !== -1 ||
      scope.resolveUpvalue(head.name) !== -1 ||
      globals.has(head.name) ||
      context.env?.has(head.name) === true;

    // Check for inlinable binary arithmetic
    const inlineOp = INLINE_BINARY[head.name];
    if (!headHasExplicitBinding && inlineOp !== undefined && items.length === 3) {
      compileSExpr(items[1]!, chunk, scope, globals, builtins, context, false, false);
      compileSExpr(items[2]!, chunk, scope, globals, builtins, context, false, false);
      emit(chunk, inlineOp, trace);
      return;
    }

    // Check if it's a known builtin (variadic arithmetic, string ops, etc.)
    const builtinIdx = builtins.resolve(head.name);
    if (!headHasExplicitBinding && builtinIdx !== -1) {
      // Compile args, then CALL_BUILTIN
      for (let i = 1; i < items.length; i++) {
        compileSExpr(items[i]!, chunk, scope, globals, builtins, context, false, false);
      }
      emit(chunk, Op.CALL_BUILTIN, trace);
      emitU16(chunk, builtinIdx, trace);
      emitU8(chunk, items.length - 1, trace);
      return;
    }
  }

  // Nullary constructor syntax resolves its value at execution time, including
  // constructors and functions rebound in the current lexical environment.
  if (items.length === 1 && head._tag === "Sym" && /^[A-Z]/.test(head.name)) {
    compileSymbol(head.name, chunk, scope, globals, builtins, context, trace);
    emit(chunk, Op.CALL_NULLARY, trace);
    emitU8(chunk, 0, trace);
    return;
  }
  // General function call: compile callee, compile args, CALL/TAIL_CALL
  compileSExpr(head, chunk, scope, globals, builtins, context, false, false);
  for (let i = 1; i < items.length; i++) {
    compileSExpr(items[i]!, chunk, scope, globals, builtins, context, false, false);
  }
  const argc = items.length - 1;
  if (head._tag === "Sym") {
    chunk.callNames[chunk.code.length] = head.name;
  }
  if (isTailPos) {
    emit(chunk, Op.TAIL_CALL, trace);
  } else {
    emit(chunk, Op.CALL, trace);
  }
  emitU8(chunk, argc, trace);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function traceOf(expr: SExpr): SourceTrace {
  return sourceTraceOf(expr);
}
