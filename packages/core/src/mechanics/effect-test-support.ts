/**
 * Test-only Effect elaboration, step-override typechecking, journal/park test
 * helpers, and multi-file Effect test checking (RFC 0015 & RFC 0041).
 *
 * Kept strictly outside the default host bundle: only imported by
 * `elaborate.ts`, `effect-runner.ts`, `Mechanics.ts`, and `cli/test.ts`.
 */
import type { JsonValue, PackageableDeclaration } from "../artifact/artifact.js";
import { authorNames, type Diagnostic } from "../diagnostic/diagnostic.js";
import { diagnosticLocator } from "../diagnostic/locations.js";
import { parse } from "../reader/parser.js";
import { toSExprMany } from "../reader/to-sexpr.js";
import type { SExpr } from "../reader/types.js";
import { head, list, name, normalizeEffectProgram, sym, vector } from "../surface/effect.js";
import { hasEffectDeclarations } from "./analysis.js";
import { mechanicsPackageableDeclarations } from "./artifact.js";
import { projectCheckedMechanics } from "./checked.js";
import { toCheckedEffectProgram, type CheckedEffectInfo, type EffectType } from "./checked-contract.js";
import { checkEffectForms } from "../type/effect-check.js";
import { expandEffectLibrary } from "./effect-library.js";
import { BUILTIN_EFFECT_ERRORS } from "../type/infer-effect.js";
import {
  ModuleError,
  resolveModuleGraph,
  sourceModuleResolver,
} from "../modules/graph.js";
import type { PackageTable } from "../modules/packages.js";
import { checkModuleGraph } from "../modules/check.js";
import { inferredModuleSignatures } from "../modules/signatures.js";
import type {
  EffectProgramDiagnostic,
  EffectProgramElaboration,
  EffectProgramSpan,
} from "./elaborate.js";
import { arrayItems, isAssignable, isRecord, showType } from "./types.js";

type SourceLoc = SExpr["loc"];

export interface EffectTestEntry {
  readonly name: string;
  readonly entryName: string;
  readonly span: { readonly sourceId: string; readonly startOffset: number; readonly endOffset: number };
  readonly usesManualClock?: boolean;
}

export interface StepOverrideDescriptor {
  readonly scopeId: string;
  readonly kind: "step" | "sleep";
  readonly stepName?: string;
  readonly occurrence?: number;
  readonly sleepParam?: string;
  readonly index: number;
  readonly span: { readonly sourceId: string; readonly startOffset: number; readonly endOffset: number };
}

export const SYNTHETIC_TEST_HELPERS = new Set([
  "__test_is",
  "__test_eq",
  "__test_neq",
  "__test_subset",
  "__test_expected_fail",
  "__test_journal_begin",
  "__test_journal_pop",
  "__test_journal_finish",
  "__test_replay_begin",
  "__test_replay_pop",
  "journal-truncate",
  "__test_park_duration",
  "__test_park_until",
  "__test_park_event",
  "__test_park_begin",
  "__test_park_end",
  "__test_park_completed",
  "__test_override_begin",
  "__test_override_end",
  "__test_clock_advance",
  "__test_clock_set",
]);

const SYNTHETIC_TEST_TYPES = new Set([
  "TestAssertion",
  "Journal",
  "ParkStatus",
  "ParkWaitKind",
  "ParkWait",
  "ParkOutcome",
]);

let syntheticSpanSeq = 1;
function nextSyntheticLoc(): SourceLoc {
  const n = syntheticSpanSeq++;
  return { start: -n * 2, end: -n * 2 + 1, line: 1, col: 1 };
}

function sSym(n: string, loc?: SourceLoc): SExpr {
  return { _tag: "Sym", name: n, loc: loc ?? nextSyntheticLoc() };
}
function sList(items: readonly SExpr[], loc?: SourceLoc): SExpr {
  return { _tag: "List", items, loc: loc ?? nextSyntheticLoc() };
}
function sVec(items: readonly SExpr[], loc?: SourceLoc): SExpr {
  return { _tag: "Vector", items, loc: loc ?? nextSyntheticLoc() };
}
function sStr(value: string, loc?: SourceLoc): SExpr {
  return { _tag: "Str", value, loc: loc ?? nextSyntheticLoc() };
}
function sNum(value: number, loc?: SourceLoc): SExpr {
  return { _tag: "Num", value, loc: loc ?? nextSyntheticLoc() };
}
function sMap(pairs: readonly (readonly [SExpr, SExpr])[], loc?: SourceLoc): SExpr {
  return { _tag: "Map", pairs, loc: loc ?? nextSyntheticLoc() };
}

export function isSyntheticEffectTestDeclaration(decl: PackageableDeclaration): boolean {
  if (!isRecord(decl.payload)) return false;
  const n = typeof decl.payload["name"] === "string" ? decl.payload["name"] : "";
  return (
    SYNTHETIC_TEST_TYPES.has(n) ||
    SYNTHETIC_TEST_HELPERS.has(n) ||
    n.startsWith("__forma_test_")
  );
}

const TEST_ONLY_HEADS = new Set([
  "test",
  "is",
  "is=",
  "is-not=",
  "is-subset",
  "is-fail",
  "journal-record",
  "journal-replay",
  "journal-truncate",
  "park",
  "run-parkable",
  "clock-advance",
  "clock-set",
]);

function containsTestOnlyForms(exprs: readonly SExpr[]): boolean {
  const visit = (e: SExpr): boolean => {
    if (e._tag === "Vector") return e.items.some(visit);
    if (e._tag === "Map") return e.pairs.some(([, v]) => visit(v));
    if (e._tag !== "List" || e.items.length === 0) return false;
    const h = head(e);
    if (h === "quote" || h === "quasiquote") return false;
    if (h && TEST_ONLY_HEADS.has(h)) return true;
    if (h === "handle" && e.items.slice(2).some((c) => c._tag === "List" && (head(c) === "step" || head(c) === "sleep"))) {
      return true;
    }
    return e.items.some(visit);
  };
  return exprs.some(visit);
}

function collectDeclaredErrors(exprs: readonly SExpr[]): readonly string[] {
  const errors = new Set<string>([...BUILTIN_EFFECT_ERRORS, "TestAssertion"]);
  for (const e of exprs) {
    if (e._tag !== "List") continue;
    const h = head(e);
    if ((h === "error" || h === "__error") && e.items[1]?._tag === "Sym") {
      errors.add(e.items[1].name);
    }
  }
  return [...errors];
}

function syntheticTestPrelude(existingNames: ReadonlySet<string>): readonly SExpr[] {
  const forms: SExpr[] = [];
  if (!existingNames.has("TestAssertion")) {
    forms.push(
      sList([sSym("error"), sSym("TestAssertion"), sMap([[sSym(":message"), sSym("String")]])]),
    );
  }
  if (!existingNames.has("Journal")) {
    forms.push(sList([sSym("type"), sSym("Journal"), sList([sSym("Brand"), sSym("String")])]));
  }
  if (!existingNames.has("ParkStatus")) {
    forms.push(sList([sSym("type"), sSym("ParkStatus"), sList([sSym("Union"), sSym(":completed"), sSym(":parked")])]));
  }
  if (!existingNames.has("ParkWaitKind")) {
    forms.push(
      sList([
        sSym("type"),
        sSym("ParkWaitKind"),
        sList([sSym("Union"), sSym(":none"), sSym(":duration"), sSym(":until"), sSym(":event")]),
      ]),
    );
  }
  if (!existingNames.has("ParkWait")) {
    forms.push(
      sList([
        sSym("type"),
        sSym("ParkWait"),
        sMap([
          [sSym(":kind"), sSym("ParkWaitKind")],
          [sSym(":ms"), sSym("Int")],
          [sSym(":timestamp"), sSym("Int")],
          [sSym(":event"), sSym("String")],
        ]),
      ]),
    );
  }

  const effUnitAssert = sList([sSym("Effect"), sSym("Unit"), sVec([sSym("TestAssertion")]), sVec([])]);
  const effPolyAssert = sList([sSym("Effect"), sSym("r"), sVec([sSym("TestAssertion")]), sVec([])]);
  const effUnitPure = sList([sSym("Effect"), sSym("Unit"), sVec([]), sVec([])]);
  const effIntPure = sList([sSym("Effect"), sSym("Int"), sVec([]), sVec([])]);
  const effJournalPure = sList([sSym("Effect"), sSym("Journal"), sVec([]), sVec([])]);
  const effPolyPure = sList([sSym("Effect"), sSym("r"), sVec([]), sVec([])]);
  const parkResultType = sMap([
    [sSym(":status"), sSym("ParkStatus")],
    [sSym(":value"), sList([sSym("Option"), sSym("a")])],
    [sSym(":step"), sSym("String")],
    [sSym(":occurrence"), sSym("Int")],
    [sSym(":wait"), sSym("ParkWait")],
    [sSym(":journal"), sSym("Journal")],
  ]);
  const effParkResult = sList([sSym("Effect"), parkResultType, sVec([]), sVec([])]);

  const op = (opName: string, sig: SExpr, params: readonly string[], body: SExpr) => {
    forms.push(
      sList([sSym(":"), sSym(opName), sig]),
      sList([sSym("define"), sSym(opName), sVec(params.map((p) => sSym(p))), body]),
    );
  };

  op("__test_is", sList([sSym("->"), sSym("Bool"), effUnitAssert]), ["cond"], sList([sSym("succeed"), sSym("nil")]));
  op("__test_eq", sList([sSym("->"), sSym("a"), sSym("a"), effUnitAssert]), ["a", "b"], sList([sSym("succeed"), sSym("nil")]));
  op("__test_neq", sList([sSym("->"), sSym("a"), sSym("a"), effUnitAssert]), ["a", "b"], sList([sSym("succeed"), sSym("nil")]));
  op("__test_subset", sList([sSym("->"), sSym("a"), sSym("b"), effUnitAssert]), ["a", "b"], sList([sSym("succeed"), sSym("nil")]));
  op(
    "__test_expected_fail",
    sList([sSym("->"), sSym("String"), sSym("a"), effPolyAssert]),
    ["tag", "val"],
    sList([sSym("fail"), sList([sSym("TestAssertion"), sMap([[sSym(":message"), sSym("tag")]])])]),
  );

  // Journal record / replay / truncate helpers
  op("__test_journal_begin", effIntPure, [], sList([sSym("succeed"), sNum(0)]));
  op("__test_journal_pop", sList([sSym("->"), sSym("Int"), effUnitPure]), ["id"], sList([sSym("succeed"), sSym("nil")]));
  op(
    "__test_journal_finish",
    sList([sSym("->"), sSym("Int"), effJournalPure]),
    ["id"],
    sList([sSym("succeed"), sList([sSym("Journal"), sStr("")])]),
  );
  op(
    "__test_replay_begin",
    sList([sSym("->"), sSym("Journal"), sSym("String"), effIntPure]),
    ["j", "mode"],
    sList([sSym("succeed"), sNum(0)]),
  );
  op("__test_replay_pop", sList([sSym("->"), sSym("Int"), effUnitPure]), ["id"], sList([sSym("succeed"), sSym("nil")]));

  // Pure function: (journal-truncate journal n) -> Journal
  forms.push(
    sList([sSym(":"), sSym("journal-truncate"), sList([sSym("->"), sSym("Journal"), sSym("Int"), sSym("Journal")])]),
    sList([sSym("define"), sSym("journal-truncate"), sList([sSym("fn"), sVec([sSym("j"), sSym("n")]), sSym("j")])]),
  );

  // Park helpers: `(or-die (fail (TestAssertion ...)))` has polymorphic success type `r` and zero errors/requirements.
  const makeParkBody = () =>
    sList([
      sSym("or-die"),
      sList([sSym("fail"), sList([sSym("TestAssertion"), sMap([[sSym(":message"), sStr("park")]])])]),
    ]);
  op("__test_park_duration", sList([sSym("->"), sSym("Duration"), effPolyPure]), ["d"], makeParkBody());
  op("__test_park_until", sList([sSym("->"), sSym("Int"), effPolyPure]), ["ts"], makeParkBody());
  op("__test_park_event", sList([sSym("->"), sSym("String"), effPolyPure]), ["ev"], makeParkBody());
  op("__test_park_begin", effIntPure, [], sList([sSym("succeed"), sNum(0)]));
  op("__test_park_end", sList([sSym("->"), sSym("Int"), effUnitPure]), ["id"], sList([sSym("succeed"), sSym("nil")]));
  op(
    "__test_park_completed",
    sList([sSym("->"), sSym("Int"), sSym("a"), effParkResult]),
    ["id", "val"],
    sList([
      sSym("succeed"),
      sMap([
        [sSym(":status"), sSym(":completed")],
        [sSym(":value"), sList([sSym("Some"), sSym("val")])],
        [sSym(":step"), sStr("")],
        [sSym(":occurrence"), sNum(-1)],
        [
          sSym(":wait"),
          sMap([
            [sSym(":kind"), sSym(":none")],
            [sSym(":ms"), sNum(0)],
            [sSym(":timestamp"), sNum(0)],
            [sSym(":event"), sStr("")],
          ]),
        ],
        [sSym(":journal"), sList([sSym("Journal"), sStr("")])],
      ]),
    ]),
  );

  // Override scope helpers for (step ...) and (sleep ...) clauses in handle
  op("__test_override_begin", sList([sSym("->"), sSym("String"), effIntPure]), ["scopeId"], sList([sSym("succeed"), sNum(0)]));
  op("__test_override_end", sList([sSym("->"), sSym("Int"), effUnitPure]), ["id"], sList([sSym("succeed"), sSym("nil")]));

  // Virtual clock test controls
  op("__test_clock_advance", sList([sSym("->"), sSym("Duration"), effUnitPure]), ["d"], sList([sSym("succeed"), sSym("nil")]));
  op("__test_clock_set", sList([sSym("->"), sSym("Int"), effUnitPure]), ["ts"], sList([sSym("succeed"), sSym("nil")]));

  return forms;
}

interface RewriteState {
  counter: number;
  readonly defaultSourceId: string;
  readonly overrides: StepOverrideDescriptor[];
  readonly errors: EffectProgramDiagnostic[];
  usesManualClock: boolean;
}

function makeDiag(
  code: string,
  message: string,
  e: SExpr,
  defaultSourceId: string,
): EffectProgramDiagnostic {
  return {
    phase: "project",
    severity: "error",
    code,
    message,
    span: {
      sourceId: e.loc.sourceId ?? defaultSourceId,
      startOffset: e.loc.start,
      endOffset: e.loc.end,
      startLine: e.loc.line,
      startColumn: e.loc.col,
      endLine: e.loc.line,
      endColumn: e.loc.col,
    },
  };
}

function rewriteTestExpr(e: SExpr, state: RewriteState): SExpr {
  if (e._tag === "Vector") return vector(e, e.items.map((x) => rewriteTestExpr(x, state)));
  if (e._tag === "Map") return { ...e, pairs: e.pairs.map(([k, v]) => [k, rewriteTestExpr(v, state)] as const) };
  if (e._tag !== "List" || e.items.length === 0) return e;
  const h = head(e);
  if (h === "quote" || h === "quasiquote") return e;

  if (h === "is") {
    return list(e, [sym(e.items[0]!, "__test_is"), ...e.items.slice(1).map((x) => rewriteTestExpr(x, state))]);
  }
  if (h === "is=") {
    return list(e, [sym(e.items[0]!, "__test_eq"), ...e.items.slice(1).map((x) => rewriteTestExpr(x, state))]);
  }
  if (h === "is-not=") {
    return list(e, [sym(e.items[0]!, "__test_neq"), ...e.items.slice(1).map((x) => rewriteTestExpr(x, state))]);
  }
  if (h === "is-subset") {
    return list(e, [sym(e.items[0]!, "__test_subset"), ...e.items.slice(1).map((x) => rewriteTestExpr(x, state))]);
  }
  if (h === "clock-advance" && e.items.length === 2) {
    state.usesManualClock = true;
    return list(e, [sym(e.items[0]!, "__test_clock_advance"), rewriteTestExpr(e.items[1]!, state)]);
  }
  if (h === "clock-set" && e.items.length === 2) {
    state.usesManualClock = true;
    return list(e, [sym(e.items[0]!, "__test_clock_set"), rewriteTestExpr(e.items[1]!, state)]);
  }
  if (h === "is-fail" && e.items.length === 3 && e.items[1]?._tag === "Sym") {
    const errSym = e.items[1];
    const target = rewriteTestExpr(e.items[2]!, state);
    const id = ++state.counter;
    const vSym = sym(e, `__is_fail_v_${id}`);
    const eSym = sym(e, `__is_fail_e_${id}`);
    return list(e, [
      sym(e, "catch"),
      list(e, [
        sym(e, "do!"),
        vector(e, [vSym, target]),
        list(e, [sym(e, "__test_expected_fail"), sStr(authorNames(errSym.name), errSym.loc), vSym]),
      ]),
      list(errSym, [errSym, eSym]),
      list(e, [sym(e, "succeed"), eSym]),
    ]);
  }

  if (h === "journal-record" && e.items.length === 2) {
    const id = ++state.counter;
    const idSym = sym(e, `__jr_id_${id}`);
    const valSym = sym(e, `__jr_val_${id}`);
    const jSym = sym(e, `__jr_j_${id}`);
    const inner = rewriteTestExpr(e.items[1]!, state);
    return list(e, [
      sym(e, "do!"),
      vector(e, [
        idSym,
        list(e, [sym(e, "__test_journal_begin")]),
        valSym,
        list(e, [sym(e, "ensuring"), inner, list(e, [sym(e, "__test_journal_pop"), idSym])]),
        jSym,
        list(e, [sym(e, "__test_journal_finish"), idSym]),
      ]),
      list(e, [
        sym(e, "succeed"),
        sMap(
          [
            [sym(e, ":value"), valSym],
            [sym(e, ":journal"), jSym],
          ],
          e.loc,
        ),
      ]),
    ]);
  }

  if (h === "journal-replay" && (e.items.length === 3 || e.items.length === 5)) {
    let mode = "fail";
    if (e.items.length === 5) {
      const optKey = name(e.items[3]);
      const optVal = name(e.items[4]);
      if (optKey !== ":on-exhausted" || (optVal !== ":fail" && optVal !== ":live")) {
        state.errors.push(makeDiag("surface/invalid-form", "journal-replay accepts :on-exhausted :fail or :live.", e, state.defaultSourceId));
        return e;
      }
      mode = optVal.slice(1);
    }
    const id = ++state.counter;
    const idSym = sym(e, `__jp_id_${id}`);
    const valSym = sym(e, `__jp_val_${id}`);
    const journalArg = rewriteTestExpr(e.items[1]!, state);
    const inner = rewriteTestExpr(e.items[2]!, state);
    return list(e, [
      sym(e, "do!"),
      vector(e, [
        idSym,
        list(e, [sym(e, "__test_replay_begin"), journalArg, sStr(mode, e.loc)]),
        valSym,
        list(e, [sym(e, "ensuring"), inner, list(e, [sym(e, "__test_replay_pop"), idSym])]),
      ]),
      list(e, [sym(e, "succeed"), valSym]),
    ]);
  }

  if (h === "park" && e.items.length === 3) {
    const kindKw = name(e.items[1]);
    const arg = rewriteTestExpr(e.items[2]!, state);
    if (kindKw === ":duration") return list(e, [sym(e, "__test_park_duration"), arg]);
    if (kindKw === ":until") return list(e, [sym(e, "__test_park_until"), arg]);
    if (kindKw === ":event") return list(e, [sym(e, "__test_park_event"), arg]);
    state.errors.push(makeDiag("surface/invalid-form", "park expects :duration <Duration>, :until <Int>, or :event <String>.", e, state.defaultSourceId));
    return e;
  }

  if (h === "run-parkable" && e.items.length === 2) {
    const id = ++state.counter;
    const idSym = sym(e, `__rp_id_${id}`);
    const valSym = sym(e, `__rp_val_${id}`);
    const inner = rewriteTestExpr(e.items[1]!, state);
    return list(e, [
      sym(e, "do!"),
      vector(e, [
        idSym,
        list(e, [sym(e, "__test_park_begin")]),
        valSym,
        list(e, [sym(e, "ensuring"), inner, list(e, [sym(e, "__test_park_end"), idSym])]),
      ]),
      list(e, [sym(e, "__test_park_completed"), idSym, valSym]),
    ]);
  }

  if (h === "handle" && e.items.length >= 3) {
    const target = rewriteTestExpr(e.items[1]!, state);
    const normalClauses: SExpr[] = [];
    const stepClauses: {
      readonly stepName: string;
      readonly occurrence?: number;
      readonly body: readonly SExpr[];
      readonly clause: SExpr;
    }[] = [];
    const sleepClauses: {
      readonly param: string;
      readonly body: readonly SExpr[];
      readonly clause: SExpr;
    }[] = [];

    for (const clause of e.items.slice(2)) {
      if (clause._tag === "List" && head(clause) === "step") {
        if (clause.items.length < 3) {
          state.errors.push(makeDiag("surface/invalid-form", "handle step clause expects (step :name [occurrence] outcome).", clause, state.defaultSourceId));
          continue;
        }
        const nameNode = clause.items[1]!;
        const stepName = nameNode._tag === "Str" ? nameNode.value : name(nameNode)?.startsWith(":") ? name(nameNode)!.slice(1) : undefined;
        if (!stepName) {
          state.errors.push(makeDiag("surface/invalid-form", "handle step clause name must be a keyword or string literal.", nameNode, state.defaultSourceId));
          continue;
        }
        let occurrence: number | undefined;
        let bodyStart = 2;
        if (clause.items.length >= 4 && clause.items[2]?._tag === "Num" && Number.isInteger(clause.items[2].value)) {
          occurrence = clause.items[2].value;
          bodyStart = 3;
        }
        const rawBody = clause.items.slice(bodyStart).map((x) => rewriteTestExpr(x, state));
        stepClauses.push({ stepName, ...(occurrence !== undefined ? { occurrence } : {}), body: rawBody, clause });
        continue;
      }
      if (clause._tag === "List" && head(clause) === "sleep") {
        if (clause.items.length < 3) {
          state.errors.push(makeDiag("surface/invalid-form", "handle sleep clause expects (sleep [d] body...).", clause, state.defaultSourceId));
          continue;
        }
        let param = "_";
        let bodyStart = 1;
        if (clause.items[1]?._tag === "Vector") {
          bodyStart = 2;
          if (clause.items[1].items[0]?._tag === "Sym") param = clause.items[1].items[0].name;
        }
        const rawBody = clause.items.slice(bodyStart).map((x) => rewriteTestExpr(x, state));
        sleepClauses.push({ param, body: rawBody, clause });
        continue;
      }
      normalClauses.push(rewriteTestExpr(clause, state));
    }

    if (stepClauses.length === 0 && sleepClauses.length === 0) {
      return list(e, [e.items[0]!, target, ...normalClauses]);
    }

    const scopeNum = ++state.counter;
    const scopeId = `__ov_scope_${scopeNum}`;
    const idSym = sym(e, `__ov_id_${scopeNum}`);
    const valSym = sym(e, `__ov_val_${scopeNum}`);

    const mainExpr =
      normalClauses.length > 0
        ? list(e, [e.items[0]!, target, ...normalClauses])
        : target;

    // Build dead-branch typechecking bindings so every step/sleep override is
    // type-checked in the exact lexical scope of `handle` and projected into IR.
    const deadBindings: SExpr[] = [];
    let idx = 0;
    for (const sc of stepClauses) {
      const bodyExpr = sc.body.length === 1 ? sc.body[0]! : list(sc.clause, [sym(sc.clause, "do"), ...sc.body]);
      deadBindings.push(sym(sc.clause, `__ov_item_${idx}`), bodyExpr);
      state.overrides.push({
        scopeId,
        kind: "step",
        stepName: sc.stepName,
        ...(sc.occurrence !== undefined ? { occurrence: sc.occurrence } : {}),
        index: idx,
        span: {
          sourceId: sc.clause.loc.sourceId ?? state.defaultSourceId,
          startOffset: sc.clause.loc.start,
          endOffset: sc.clause.loc.end,
        },
      });
      idx += 1;
    }
    for (const sl of sleepClauses) {
      const bodyExpr = sl.body.length === 1 ? sl.body[0]! : list(sl.clause, [sym(sl.clause, "do"), ...sl.body]);
      const wrapped =
        sl.param !== "_"
          ? list(sl.clause, [
              sym(sl.clause, "let"),
              vector(sl.clause, [
                sym(sl.clause, sl.param),
                list(sl.clause, [sym(sl.clause, "millis"), { _tag: "Num", value: 0, loc: sl.clause.loc }]),
              ]),
              bodyExpr,
            ])
          : bodyExpr;
      deadBindings.push(sym(sl.clause, `__ov_item_${idx}`), wrapped);
      state.overrides.push({
        scopeId,
        kind: "sleep",
        sleepParam: sl.param,
        index: idx,
        span: {
          sourceId: sl.clause.loc.sourceId ?? state.defaultSourceId,
          startOffset: sl.clause.loc.start,
          endOffset: sl.clause.loc.end,
        },
      });
      idx += 1;
    }

    const deadBranch = list(e, [
      sym(e, "do!"),
      vector(e, deadBindings),
      list(e, [
        sym(e, "fail"),
        list(e, [sSym("TestAssertion", e.loc), sMap([[sSym(":message", e.loc), sStr("unreachable", e.loc)]], e.loc)]),
      ]),
    ]);

    return list(e, [
      sym(e, "do!"),
      vector(e, [
        idSym,
        list(e, [sym(e, "__test_override_begin"), sStr(scopeId, e.loc)]),
        valSym,
        list(e, [
          sym(e, "ensuring"),
          list(e, [sym(e, "if"), { _tag: "Bool", value: true, loc: e.loc }, mainExpr, deadBranch]),
          list(e, [sym(e, "__test_override_end"), idSym]),
        ]),
      ]),
      list(e, [sym(e, "succeed"), valSym]),
    ]);
  }

  return list(e, e.items.map((x) => rewriteTestExpr(x, state)));
}

export interface PreparedEffectTests {
  readonly ok: boolean;
  readonly hasTests: boolean;
  readonly exprs: readonly SExpr[];
  readonly tests: readonly EffectTestEntry[];
  readonly overrides: readonly StepOverrideDescriptor[];
  readonly diagnostics: readonly EffectProgramDiagnostic[];
}

/**
 * Lower top-level `(test "name" body...)`, assertions, journal/park helpers,
 * and `handle` step/sleep clauses into standard Effect operations so the
 * unified HM checker validates everything without adding test machinery to
 * the default host bundle.
 */
export function prepareEffectTestForms(
  authored: readonly SExpr[],
  sourceId: string,
): PreparedEffectTests {
  if (!containsTestOnlyForms(authored)) {
    return { ok: true, hasTests: false, exprs: authored, tests: [], overrides: [], diagnostics: [] };
  }

  const allErrors = collectDeclaredErrors(authored);
  const existingNames = new Set<string>();
  for (const e of authored) {
    if (e._tag === "List" && e.items[1]?._tag === "Sym") {
      existingNames.add(e.items[1].name);
    }
  }
  const seenNames = new Set<string>();
  const tests: EffectTestEntry[] = [];
  const out: SExpr[] = [...syntheticTestPrelude(existingNames)];
  const state: RewriteState = { counter: 0, defaultSourceId: sourceId, overrides: [], errors: [], usesManualClock: false };

  // Detect module-level helpers that call clock-advance / clock-set.
  let moduleUsesManualClock = false;
  for (const e of authored) {
    if (e._tag === "List" && head(e) !== "test") {
      const checkManual = (x: SExpr): boolean => {
        if (x._tag === "Vector") return x.items.some(checkManual);
        if (x._tag === "Map") return x.pairs.some(([, v]) => checkManual(v));
        if (x._tag !== "List" || x.items.length === 0) return false;
        const ch = head(x);
        if (ch === "quote" || ch === "quasiquote") return false;
        if (ch === "clock-advance" || ch === "clock-set") return true;
        return x.items.some(checkManual);
      };
      if (checkManual(e)) moduleUsesManualClock = true;
    }
  }

  for (const e of authored) {
    if (e._tag === "List" && head(e) === "test") {
      const nameNode = e.items[1];
      if (!nameNode || nameNode._tag !== "Str" || e.items.length < 3) {
        return {
          ok: false,
          hasTests: true,
          exprs: [],
          tests: [],
          overrides: [],
          diagnostics: [makeDiag("surface/invalid-form", "test expects a literal string name and at least one body expression.", e, sourceId)],
        };
      }
      const testName = nameNode.value;
      if (seenNames.has(testName)) {
        return {
          ok: false,
          hasTests: true,
          exprs: [],
          tests: [],
          overrides: [],
          diagnostics: [makeDiag("test/duplicate-name", `Duplicate test name "${testName}" in ${sourceId}.`, e, sourceId)],
        };
      }
      seenNames.add(testName);

      let bodyStart = 2;
      if (e.items[2] && name(e.items[2]) === ":tags" && e.items[3]?._tag === "Vector") {
        bodyStart = 4;
      }
      const rawBody = e.items.slice(bodyStart);
      if (rawBody.length === 0) {
        return {
          ok: false,
          hasTests: true,
          exprs: [],
          tests: [],
          overrides: [],
          diagnostics: [makeDiag("surface/invalid-form", "test expects at least one body expression.", e, sourceId)],
        };
      }

      const entryName = `__forma_test_${tests.length}`;
      const testSourceId = e.loc.sourceId ?? sourceId;
      state.usesManualClock = false;
      const rewrittenBody = rawBody.map((item) => rewriteTestExpr(item, state));
      tests.push({
        name: testName,
        entryName,
        span: { sourceId: testSourceId, startOffset: e.loc.start, endOffset: e.loc.end },
        ...(state.usesManualClock || moduleUsesManualClock ? { usesManualClock: true } : {}),
      });
      const errVec = vector(e, allErrors.map((en) => sym(e, en)));
      const sig = list(e, [
        sym(e, ":"),
        sym(e, entryName),
        list(e, [sym(e, "Effect"), sym(e, "Unit"), errVec, vector(e, [])]),
      ]);
      const def = list(e, [
        sym(e, "define"),
        sym(e, entryName),
        vector(e, []),
        ...rewrittenBody,
        list(e, [sym(e, "succeed"), sym(e, "nil")]),
      ]);
      out.push(sig, def);
    } else {
      out.push(rewriteTestExpr(e, state));
    }
  }

  if (state.errors.length > 0) {
    return { ok: false, hasTests: true, exprs: [], tests, overrides: [], diagnostics: state.errors };
  }
  return { ok: true, hasTests: true, exprs: out, tests, overrides: state.overrides, diagnostics: [] };
}

/**
 * Type-check every pre-filled `(step :name [idx] outcome)` override against
 * the named step's projected output type and declared error set.
 */
export function validateStepOverrides(
  declarations: readonly PackageableDeclaration[],
  info: CheckedEffectInfo,
  overrides: readonly StepOverrideDescriptor[],
  sourceLocator: (sourceId: string, startOffset: number, endOffset: number) => EffectProgramSpan,
): readonly EffectProgramDiagnostic[] {
  const stepOverrides = overrides.filter((o) => o.kind === "step");
  if (stepOverrides.length === 0) return [];

  // 1. Collect every named (step :name body) and its projected EffectType(s).
  const stepTypes = new Map<string, EffectType[]>();
  const collectSteps = (node: JsonValue | undefined): void => {
    if (Array.isArray(node)) {
      node.forEach(collectSteps);
      return;
    }
    if (!isRecord(node)) return;
    if (node["kind"] === "Step" && typeof node["name"] === "string") {
      const eff = info.effectTypes.get(node) ?? (isRecord(node["body"]) ? info.effectTypes.get(node["body"]) : undefined);
      if (eff) {
        const listForStep = stepTypes.get(node["name"]);
        if (listForStep) listForStep.push(eff);
        else stepTypes.set(node["name"], [eff]);
      }
    }
    for (const [k, v] of Object.entries(node)) {
      if (k !== "span" && k !== "effect") collectSteps(v);
    }
  };
  for (const decl of declarations) {
    collectSteps(decl.payload);
  }

  // 2. Locate each override scope's dead-branch bindings in projected IR.
  const overrideBindingsByScope = new Map<string, readonly JsonValue[]>();
  const findScopes = (node: JsonValue | undefined): void => {
    if (Array.isArray(node)) {
      node.forEach(findScopes);
      return;
    }
    if (!isRecord(node)) return;
    if (node["kind"] === "Do") {
      const bindings = arrayItems(node["bindings"]).filter(isRecord);
      const firstVal = bindings[0]?.["value"];
      if (
        isRecord(firstVal) &&
        firstVal["kind"] === "OperationCall" &&
        firstVal["operation"] === "__test_override_begin"
      ) {
        const arg0 = arrayItems(firstVal["args"])[0];
        const scopeId = isRecord(arg0) && arg0["kind"] === "Literal" && typeof arg0["value"] === "string" ? arg0["value"] : undefined;
        const ensuringNode = bindings[1]?.["value"];
        const ifNode = isRecord(ensuringNode) && ensuringNode["kind"] === "Combinator" ? arrayItems(ensuringNode["args"])[0] : undefined;
        const deadDo = isRecord(ifNode) && ifNode["kind"] === "If" ? ifNode["else"] : undefined;
        if (scopeId && isRecord(deadDo) && deadDo["kind"] === "Do") {
          overrideBindingsByScope.set(
            scopeId,
            arrayItems(deadDo["bindings"]).filter(isRecord).map((b) => b["value"]!),
          );
        }
      }
    }
    for (const [k, v] of Object.entries(node)) {
      if (k !== "span" && k !== "effect") findScopes(v);
    }
  };
  for (const decl of declarations) {
    findScopes(decl.payload);
  }

  // 3. Validate each step override's output type and error set against the step.
  const diagnostics: EffectProgramDiagnostic[] = [];
  for (const ov of stepOverrides) {
    const stepName = ov.stepName!;
    const span = sourceLocator(ov.span.sourceId, ov.span.startOffset, ov.span.endOffset);
    const candidates = stepTypes.get(stepName);
    if (!candidates || candidates.length === 0) {
      diagnostics.push({
        phase: "check",
        severity: "error",
        code: "mechanics/unknown-step",
        message: `Unknown step :${stepName}; no (step :${stepName} ...) declaration found in scope.`,
        span,
      });
      continue;
    }
    const bindingNode = overrideBindingsByScope.get(ov.scopeId)?.[ov.index];
    const overEff = isRecord(bindingNode) ? info.effectTypes.get(bindingNode) : undefined;
    if (!overEff) continue;

    // Check output type (Fail/park have success type Never or a fresh var, which fits any step output).
    const isFailOrNever =
      overEff.success.kind === "never" ||
      overEff.success.kind === "var" ||
      (isRecord(bindingNode) && bindingNode["kind"] === "Fail");
    const matchingStep = candidates.find(
      (stepEff) => isFailOrNever || isAssignable(overEff.success, stepEff.success, info.env),
    );
    const stepEff = matchingStep ?? candidates[0]!;
    if (!isFailOrNever && !matchingStep) {
      diagnostics.push({
        phase: "check",
        severity: "error",
        code: "typecheck/type-mismatch",
        message: `Pre-filled outcome for step :${stepName} has type ${authorNames(showType(overEff.success))}, expected ${authorNames(showType(stepEff.success))}.`,
        span,
      });
    }

    // Check declared error set: every error the override can raise must be in the step's error set.
    for (const errName of overEff.errors.keys()) {
      if (errName === "TestAssertion") continue;
      if (!stepEff.errors.has(errName)) {
        const declared = [...stepEff.errors.keys()].map(authorNames);
        diagnostics.push({
          phase: "check",
          severity: "error",
          code: "mechanics/undeclared-error",
          message: `Pre-filled outcome for step :${stepName} fails with ${authorNames(errName)}, which is not in step :${stepName}'s declared error set (${declared.length ? `[${declared.join(" ")}]` : "[]"}).`,
          span,
        });
      }
    }
  }

  return diagnostics;
}

/** Rewrite synthetic `__forma_test_N` requirement diagnostics into `test/requirement`. */
export function remapEffectTestDiagnostics(
  diagnostics: readonly EffectProgramDiagnostic[],
  tests: readonly EffectTestEntry[],
): readonly EffectProgramDiagnostic[] {
  if (tests.length === 0) return diagnostics;
  const byEntry = new Map(tests.map((t) => [t.entryName, t]));
  return diagnostics.map((d) => {
    const match = d.message.match(/__forma_test_\d+/);
    const matchedTest = match
      ? byEntry.get(match[0])
      : d.span
        ? tests.find(
            (t) =>
              t.span.sourceId === d.span!.sourceId &&
              d.span!.startOffset >= t.span.startOffset &&
              d.span!.endOffset <= t.span.endOffset,
          )
        : undefined;
    if (
      matchedTest &&
      (d.code === "mechanics/undeclared-requirement" || d.code === "mechanics/unhandled-effect")
    ) {
      const reqMatch = d.message.match(/requires\s+([^\s,;]+)/);
      const reqName = reqMatch ? authorNames(reqMatch[1]!) : "a service";
      return {
        ...d,
        code: "test/requirement",
        message: `Test "${matchedTest.name}" requires ${reqName}, which is not supplied by a handle or provide.`,
      };
    }
    const cleaned = authorNames(d.message);
    return cleaned === d.message ? d : { ...d, message: cleaned };
  });
}

function blankSpan(source: string, start: number, end: number): string {
  return (
    source.slice(0, start) +
    source.slice(start, end).replace(/[^\r\n]/g, " ") +
    source.slice(end)
  );
}

/**
 * Blank `(import "forma:test" ...)` (and dormant `(test ...)` in non-entry
 * modules) while preserving every byte offset and line/column number.
 */
function sanitizeEffectModuleSource(source: string, isEntry: boolean): string {
  const parsed = parse(source);
  if (parsed.errors.length > 0) return source;
  const exprs = toSExprMany(parsed.redTree);
  const blanks: (readonly [number, number])[] = [];
  for (const e of exprs) {
    if (e._tag !== "List") continue;
    const h = head(e);
    if (h === "import" && e.items[1]?._tag === "Str" && e.items[1].value === "forma:test") {
      blanks.push([e.loc.start, e.loc.end]);
    } else if (!isEntry && (h === "test" || h === "test-rejects" || h === "test-ir")) {
      blanks.push([e.loc.start, e.loc.end]);
    }
  }
  let result = source;
  for (let i = blanks.length - 1; i >= 0; i--) {
    const [start, end] = blanks[i]!;
    result = blankSpan(result, start, end);
  }
  return result;
}

function tagExprSourceId(expr: SExpr, sourceId: string): SExpr {
  const loc = expr.loc.sourceId ? expr.loc : { ...expr.loc, sourceId };
  switch (expr._tag) {
    case "List":
      return { ...expr, loc, items: expr.items.map((item) => tagExprSourceId(item, sourceId)) };
    case "Vector":
      return { ...expr, loc, items: expr.items.map((item) => tagExprSourceId(item, sourceId)) };
    case "Set":
      return { ...expr, loc, items: expr.items.map((item) => tagExprSourceId(item, sourceId)) };
    case "Map":
      return { ...expr, loc, pairs: expr.pairs.map(([k, v]) => [tagExprSourceId(k, sourceId), tagExprSourceId(v, sourceId)] as const) };
    default:
      return { ...expr, loc };
  }
}

/** True if any module in `modules` contains Effect declarations (`service`, `layer`, `Effect` signatures). */
export function isEffectModuleGraphSources(
  modules: readonly { readonly id: string; readonly source: string }[],
): boolean {
  for (const mod of modules) {
    const parsed = parse(mod.source);
    if (parsed.errors.length > 0) continue;
    if (hasEffectDeclarations(toSExprMany(parsed.redTree))) return true;
  }
  return false;
}

export interface CheckedEffectTestModule {
  readonly ok: boolean;
  readonly elaboration?: EffectProgramElaboration;
  readonly tests: readonly EffectTestEntry[];
  readonly sources: ReadonlyMap<string, string>;
  readonly diagnostics: readonly Diagnostic[];
}

function makeSpanLocator(sources: ReadonlyMap<string, string>) {
  return (sourceId: string, startOffset: number, endOffset: number): EffectProgramSpan => {
    const src = sources.get(sourceId) ?? "";
    const locate = diagnosticLocator(() => src);
    const located = locate({
      code: "check",
      severity: "error",
      message: "",
      span: { sourceId, startOffset, endOffset },
    });
    const s = located.span;
    return {
      sourceId,
      startOffset,
      endOffset,
      startLine: s?.startLine ?? 1,
      startColumn: s?.startColumn ?? 1,
      endLine: s?.endLine ?? 1,
      endColumn: s?.endColumn ?? 1,
    };
  };
}

/**
 * Resolve, typecheck, and elaborate a multi-file (or single-file) Effect test
 * module graph for `forma test`, keeping imported tests dormant and validating
 * all test requirements and step overrides before execution.
 */
export function checkEffectTestModuleGraph(
  modules: readonly { readonly id: string; readonly source: string }[],
  entryId: string,
  packages?: PackageTable,
): CheckedEffectTestModule {
  const sources = new Map(modules.map((m) => [m.id, m.source]));
  const locate = diagnosticLocator((id) => sources.get(id));
  const sanitized = modules.map((m) => ({
    id: m.id,
    source: sanitizeEffectModuleSource(m.source, m.id === entryId),
  }));
  const entry = sanitized.find((m) => m.id === entryId);
  if (!entry) {
    return {
      ok: false,
      tests: [],
      sources,
      diagnostics: [{ code: "io/error", severity: "error", message: `Entry module ${entryId} not found.` }],
    };
  }

  let resolved;
  try {
    resolved = resolveModuleGraph(
      entry,
      sourceModuleResolver(sanitized),
      packages ? { packages } : {},
    );
  } catch (error) {
    if (error instanceof ModuleError) {
      return { ok: false, tests: [], sources, diagnostics: error.diagnostics.map(locate) };
    }
    return {
      ok: false,
      tests: [],
      sources,
      diagnostics: [{ code: "typecheck/error", severity: "error", message: error instanceof Error ? error.message : String(error) }],
    };
  }

  // Run module privacy/interface checks on non-test declarations first (excluding entry tests).
  const nonTestModules = sanitized.map((m) => ({
    id: m.id,
    source: m.id === entryId ? sanitizeEffectModuleSource(m.source, false) : m.source,
  }));
  try {
    const nonTestResolved = resolveModuleGraph(
      nonTestModules.find((m) => m.id === entryId)!,
      sourceModuleResolver(nonTestModules),
      packages ? { packages } : {},
    );
    const modCheck = checkModuleGraph(nonTestResolved);
    if (!modCheck.ok) {
      return { ok: false, tests: [], sources, diagnostics: modCheck.diagnostics.map(locate) };
    }
    const combinedExprs: SExpr[] = [];
    for (const mod of resolved.modules) {
      const expanded = mod.compileTime?.expand(mod.expressions) ?? mod.expressions;
      const env = modCheck.environments.get(mod.id);
      const withSigs = env
        ? inferredModuleSignatures({ ...mod, expressions: expanded }, env)
        : expanded;
      for (const expr of withSigs) {
        if (mod.id === entryId && (head(expr) === "test-rejects" || head(expr) === "test-ir")) continue;
        combinedExprs.push(tagExprSourceId(expr, mod.id));
      }
    }

    const expandedLib = expandEffectLibrary(combinedExprs, entryId);
    if (!expandedLib.ok) {
      return {
        ok: false,
        tests: [],
        sources,
        diagnostics: expandedLib.diagnostics.map((d) =>
          locate({
            code: d.code,
            severity: "error",
            phase: "elaborate",
            message: authorNames(d.message),
            ...(d.span ? { span: d.span } : {}),
          }),
        ),
      };
    }

    const prepared = prepareEffectTestForms(expandedLib.exprs, entryId);
    if (!prepared.ok) {
      return {
        ok: false,
        tests: [],
        sources,
        diagnostics: prepared.diagnostics.map((d) =>
          locate({
            code: d.code,
            severity: d.severity,
            phase: "typecheck",
            message: authorNames(d.message),
            ...(d.span ? { span: d.span } : {}),
          }),
        ),
      };
    }

    let normalized: readonly SExpr[];
    try {
      normalized = normalizeEffectProgram(prepared.exprs);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const details = error instanceof Error && "details" in error && typeof error.details === "object" && error.details !== null
        ? (error.details as Record<string, unknown>)
        : undefined;
      const code = typeof details?.["code"] === "string" ? details["code"] : "elaborate/diagnostic";
      const loc = error instanceof Error && "loc" in error ? (error.loc as SourceLoc | undefined) : undefined;
      return {
        ok: false,
        tests: prepared.tests,
        sources,
        diagnostics: [
          locate({
            code,
            severity: "error",
            phase: "elaborate",
            message: authorNames(msg),
            ...(loc ? { span: { sourceId: loc.sourceId ?? entryId, startOffset: loc.start, endOffset: loc.end } } : {}),
          }),
        ],
      };
    }

    const bySource = new Map<string, SExpr[]>();
    for (const expr of normalized) {
      const sid = expr.loc.sourceId ?? entryId;
      let bucket = bySource.get(sid);
      if (!bucket) {
        bucket = [];
        bySource.set(sid, bucket);
      }
      bucket.push(expr);
    }
    const declarations: PackageableDeclaration[] = [];
    const projDiagnostics: Diagnostic[] = [];
    for (const [sid, exprsForSource] of bySource) {
      const proj = mechanicsPackageableDeclarations(exprsForSource, sid, true, normalized);
      if (proj.ok) declarations.push(...proj.declarations);
      else projDiagnostics.push(...proj.diagnostics.map((d) => ({ ...d, severity: "error" as const, phase: "elaborate" as const })));
    }
    if (projDiagnostics.length > 0) {
      return {
        ok: false,
        tests: prepared.tests,
        sources,
        diagnostics: projDiagnostics.map(locate),
      };
    }

    const hm = checkEffectForms(prepared.exprs, sources.get(entryId), { sourceId: entryId });
    const checked = projectCheckedMechanics(declarations, hm, entryId);
    const program = toCheckedEffectProgram(checked);
    const spanLoc = makeSpanLocator(sources);
    const rawDiags: EffectProgramDiagnostic[] = checked.diagnostics.map((d) => ({
      phase: "check",
      severity: d.severity === "info" ? "warning" : d.severity,
      code: d.code,
      message: d.message,
      ...(d.details ? { details: d.details } : {}),
      ...(d.span ? { span: spanLoc(d.span.sourceId, d.span.startOffset, d.span.endOffset) } : {}),
      ...(d.help ? { help: d.help } : {}),
    }));
    const overrideDiags = validateStepOverrides(program.declarations, program.info, prepared.overrides, spanLoc);
    const remapped = remapEffectTestDiagnostics([...rawDiags, ...overrideDiags], prepared.tests);
    const diagnostics: Diagnostic[] = remapped.map((d) =>
      locate({
        code: d.code,
        severity: d.severity,
        phase: "typecheck",
        message: authorNames(d.message),
        ...(d.span ? { span: d.span } : {}),
        ...(d.details ? { details: d.details } : {}),
        ...(d.help ? { help: d.help } : {}),
      }),
    );

    const ok = program.ok && !diagnostics.some((d) => d.severity === "error");
    return {
      ok,
      elaboration: {
        ok,
        declarations: program.declarations,
        diagnostics: remapped,
        check: program.info,
        program,
        tests: prepared.tests,
        stepOverrides: prepared.overrides,
      },
      tests: prepared.tests,
      sources,
      diagnostics,
    };
  } catch (error) {
    if (error instanceof ModuleError) {
      return { ok: false, tests: [], sources, diagnostics: error.diagnostics.map(locate) };
    }
    return {
      ok: false,
      tests: [],
      sources,
      diagnostics: [{ code: "typecheck/error", severity: "error", message: error instanceof Error ? error.message : String(error) }],
    };
  }
}
