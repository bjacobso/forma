import { Effect, Ref } from "effect";
import {
  authorNames,
  type RepairConfidence,
  type RepairPlan,
  type TypedHoleBinding,
  type TypedHoleDiagnosticDetails,
} from "../diagnostic/diagnostic.js";
import { InferContext, type ADTInfo, type PendingHole } from "./context.js";
import { showDiagnosticType } from "./diagnostic-types.js";
import {
  coversRequirementKey,
  effectSetOf,
  extractOperationalEffect,
  hasSetVariable,
  isSetVariableKey,
  type OperationalEffect,
} from "./effect-sets.js";
import { originOf } from "./infer-core.js";
import { instantiate } from "./scheme-ops.js";
import { applyEnv, applyType, type Subst } from "./substitution.js";
import { flattenRow, ftvType, frvType, fevType, type Scheme, type Type } from "./types.js";
import { unify } from "./unify.js";

const MAX_CANDIDATES = 10;
const MAX_REPAIRS = 12;
const MAX_MATCH_SKELETONS = 2;
const MAX_APP_PLANS = 4;
const MAX_APP_TRIALS = 40;
const MAX_APP_ARITY = 3;
const MAX_SEARCH_MS = 250;

const ORIGIN_RANK: Record<TypedHoleBinding["origin"], number> = {
  local: 0,
  scope: 1,
  module: 2,
  import: 3,
  global: 4,
};

/** Inspect lowered expressions only: quoted data and patterns are not variables. */
export function hasHoles(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasHoles);
  if (!value || typeof value !== "object") return false;
  const node = value as Record<string, unknown>;
  if (node._tag === "Var" && typeof node.name === "string") return node.name.startsWith("?");
  if (node._tag === "LQuoted") return false;
  return Object.entries(node).some(([key, child]) => key !== "span" && key !== "signature" && hasHoles(child));
}

function classifyOrigin(
  rawName: string,
  scheme: Scheme,
  hole: PendingHole,
): TypedHoleBinding["origin"] {
  if (hole.scopeNames.has(rawName)) return "scope";
  if (!hole.globals.has(rawName)) return "local";
  if (hole.importNames.has(rawName)) return "import";
  if (hole.moduleNames.has(rawName)) {
    // Top-level definitions carry a declaration span; a shadowing local binding does not.
    if (scheme.declaration === undefined && !rawName.includes(".")) return "local";
    return "module";
  }
  if (rawName.includes("__forma_")) return "import";
  return "global";
}

interface EffectCompatibility {
  readonly compatible: boolean;
  readonly confidence: RepairConfidence;
  readonly obligations: readonly string[];
}

function checkEffectCompatibility(
  eff: OperationalEffect,
  allowedErrors: readonly string[] | "unknown",
  allowedRequirements: readonly string[] | "unknown",
): EffectCompatibility {
  const obligations: string[] = [];
  const concreteErrors = [...eff.errors.keys()].filter((k) => !isSetVariableKey(k)).sort();
  const concreteReqs = [...eff.requirements.keys()].filter((k) => !isSetVariableKey(k)).sort();

  if (allowedErrors !== "unknown") {
    const allowedSet = new Set(allowedErrors);
    for (const err of concreteErrors) {
      if (!allowedSet.has(err)) {
        return { compatible: false, confidence: "speculative", obligations: [] };
      }
    }
  } else if (concreteErrors.length > 0) {
    obligations.push(`verify error(s): ${concreteErrors.join(", ")}`);
  }

  if (allowedRequirements !== "unknown") {
    const allowedReqSet = effectSetOf(allowedRequirements);
    for (const req of concreteReqs) {
      if (!coversRequirementKey(allowedReqSet, req)) {
        return { compatible: false, confidence: "speculative", obligations: [] };
      }
    }
  } else if (concreteReqs.length > 0) {
    obligations.push(`verify requirement(s): ${concreteReqs.join(", ")}`);
  }

  if (obligations.length > 0) {
    return { compatible: true, confidence: "likely", obligations };
  }
  return { compatible: true, confidence: "safe", obligations: [] };
}

function peelFunctionParams(type: Type): { readonly params: readonly Type[]; readonly ret: Type } | undefined {
  if (type._tag !== "TFun") return undefined;
  const maxSteps = typeof type.arity === "number" && type.arity > 0 ? type.arity : MAX_APP_ARITY;
  if (maxSteps > MAX_APP_ARITY) return undefined;
  const params: Type[] = [];
  let cursor: Type = type;
  while (cursor._tag === "TFun" && params.length < maxSteps) {
    if (cursor.rest !== undefined) return undefined;
    params.push(cursor.arg);
    cursor = cursor.res;
    if (typeof type.arity === "number" && params.length === type.arity) break;
  }
  if (params.length === 0 || params.length > MAX_APP_ARITY) return undefined;
  return { params, ret: cursor };
}

function sanitizeHoleIdentifier(raw: string): string {
  const stripped = raw.replace(/^:+/, "").replace(/^"+|"+$/g, "").replace(/[^A-Za-z0-9_-]+/g, "-");
  const trimmed = stripped.replace(/^-+|-+$/g, "").toLowerCase();
  return trimmed || "arm";
}

function buildRecordSkeleton(
  target: Type,
  nominalRecords: ReadonlyMap<string, Type>,
): string | undefined {
  const resolved = target._tag === "TCon" ? (nominalRecords.get(target.name) ?? target) : target;
  if (resolved._tag !== "TRow") return undefined;
  const { fields, tail } = flattenRow(resolved.row);
  if (tail._tag !== "REmpty" || fields.size === 0) return undefined;
  const entries: string[] = [];
  for (const label of fields.keys()) {
    const key = label.startsWith(":") ? label : `:${label}`;
    const holeName = sanitizeHoleIdentifier(key);
    entries.push(`${key} ?${holeName}`);
  }
  return `{${entries.join(" ")}}`;
}

function buildMatchSkeleton(
  scrutineeName: string,
  scrutineeType: Type,
  adtRegistry: ReadonlyMap<string, ADTInfo>,
): string | undefined {
  if (scrutineeType._tag === "TApp" && scrutineeType.con._tag === "TCon") {
    const conName = authorNames(scrutineeType.con.name);
    if (conName === "Option" && scrutineeType.args.length === 1) {
      return `(match ${scrutineeName}\n  (Some value) ?some-arm\n  None ?none-arm)`;
    }
    if (conName === "Result" && scrutineeType.args.length === 2) {
      return `(match ${scrutineeName}\n  (Ok value) ?ok-arm\n  (Err err) ?err-arm)`;
    }
    if (conName === "Union" && scrutineeType.args.length > 0) {
      const arms: string[] = [];
      for (const member of scrutineeType.args) {
        if (member._tag !== "TCon") return undefined;
        const label = authorNames(member.name);
        if (!label.startsWith(":") && !label.startsWith("\"") && label !== "true" && label !== "false") {
          return undefined;
        }
        arms.push(`${label} ?${sanitizeHoleIdentifier(label)}-arm`);
      }
      if (arms.length > 0) {
        return `(match ${scrutineeName}\n  ${arms.join("\n  ")})`;
      }
    }
    const adt = adtRegistry.get(scrutineeType.con.name) ?? adtRegistry.get(conName);
    if (adt && adt.constructors.size > 0) {
      return formatAdtMatch(scrutineeName, adt);
    }
  }
  if (scrutineeType._tag === "TCon") {
    const authored = authorNames(scrutineeType.name);
    const adt = adtRegistry.get(scrutineeType.name) ?? adtRegistry.get(authored);
    if (adt && adt.constructors.size > 0) {
      return formatAdtMatch(scrutineeName, adt);
    }
  }
  return undefined;
}

function formatAdtMatch(scrutineeName: string, adt: ADTInfo): string {
  const arms: string[] = [];
  for (const [rawCtor, arity] of adt.constructors) {
    const ctor = authorNames(rawCtor);
    const holeName = `${sanitizeHoleIdentifier(ctor)}-arm`;
    if (arity === 0) {
      arms.push(`${ctor} ?${holeName}`);
    } else {
      const vars = arity === 1 ? ["v"] : Array.from({ length: arity }, (_, i) => `v${i + 1}`);
      arms.push(`(${ctor} ${vars.join(" ")}) ?${holeName}`);
    }
  }
  return `(match ${scrutineeName}\n  ${arms.join("\n  ")})`;
}

interface VisibleBinding {
  readonly rawName: string;
  readonly name: string;
  readonly scheme: Scheme;
  readonly origin: TypedHoleBinding["origin"];
}

/** Staged RFC 0026 typed-hole analysis: exact fits, skeletons, and bounded 1-step applications. */
export const reportHoles = Effect.gen(function* () {
  const ctx = yield* InferContext;
  const subst = yield* Ref.get(ctx.subst);
  const nominalRecords = yield* Ref.get(ctx.nominalRecords);
  const adtRegistry = yield* Ref.get(ctx.adtRegistry);
  const constructorToType = yield* Ref.get(ctx.constructorToType);
  const sourceDigest = ctx.sourceDigest;

  for (const hole of yield* Ref.get(ctx.holes)) {
    const startMs = Date.now();
    const target = applyType(subst, hole.type);
    const targetEff = extractOperationalEffect(target);
    const holeName = authorNames(hole.expr.name);
    const expected = showDiagnosticType(target);
    const spanSourceId = hole.expr.span.sourceId ?? (ctx.sourceId || "source");
    const sameSource = !hole.expr.span.sourceId || !ctx.sourceId || hole.expr.span.sourceId === ctx.sourceId;
    const authoredTokenMatches =
      ctx.sourceText === undefined ||
      !sameSource ||
      (hole.expr.span.start >= 0 &&
        hole.expr.span.end <= ctx.sourceText.length &&
        ctx.sourceText.slice(hole.expr.span.start, hole.expr.span.end) === holeName);
    const editSpan = {
      sourceId: spanSourceId,
      startOffset: hole.expr.span.start,
      endOffset: hole.expr.span.end,
    };
    const digestPrefix = sourceDigest ? `${sourceDigest.slice(0, 8)}:` : "";
    const goalId = `goal:${digestPrefix}${spanSourceId}:${hole.expr.span.start}-${hole.expr.span.end}:${holeName}`;

    // Determine allowed errors & requirements (known vs "unknown").
    let allowedErrors: readonly string[] | "unknown" = hole.effectAllowance?.errors ?? "unknown";
    let allowedRequirements: readonly string[] | "unknown" = hole.effectAllowance?.requirements ?? "unknown";
    if (targetEff) {
      if (allowedErrors === "unknown" && !hasSetVariable(targetEff.errors)) {
        allowedErrors = [...targetEff.errors.keys()].sort();
      }
      if (allowedRequirements === "unknown" && !hasSetVariable(targetEff.requirements)) {
        allowedRequirements = [...targetEff.requirements.keys()].sort();
      }
    }

    // Collect lexically visible bindings, preserving shadowing and excluding poisoned/internal names.
    const seenAuthored = new Set<string>();
    const visibleBindings: VisibleBinding[] = [];
    for (const [rawName, scheme] of [...applyEnv(subst, hole.env)].reverse()) {
      if (rawName.startsWith("?") || rawName.startsWith("__")) continue;
      if (scheme.poisoned) continue;
      const authored = authorNames(rawName);
      if (authored.startsWith("__") || authored.includes("__forma_")) continue;
      if (seenAuthored.has(authored)) continue;
      seenAuthored.add(authored);
      visibleBindings.push({
        rawName,
        name: authored,
        scheme,
        origin: classifyOrigin(rawName, scheme, hole),
      });
    }

    const generality = (s: Scheme) =>
      ftvType(s.type).size + frvType(s.type).size + fevType(s.type).size;

    visibleBindings.sort(
      (a, b) =>
        ORIGIN_RANK[a.origin] - ORIGIN_RANK[b.origin] ||
        generality(a.scheme) - generality(b.scheme) ||
        a.name.localeCompare(b.name),
    );

    const reportedBindings: TypedHoleBinding[] = visibleBindings.map((b) => ({
      name: b.name,
      type: showDiagnosticType(b.scheme.type),
      origin: b.origin,
    }));

    const usableBindings = visibleBindings.filter((b) => !b.scheme.constraints?.length);
    const localOrScopeBindings = usableBindings.filter(
      (b) => b.origin === "local" || b.origin === "scope",
    );

    const tryMatchType = (
      candidate: Type,
    ): Effect.Effect<
      | { readonly ok: true; readonly compat: EffectCompatibility; readonly trialSubst: Subst }
      | { readonly ok: false },
      never,
      InferContext
    > =>
      Effect.gen(function* () {
        const candEff = extractOperationalEffect(candidate);
        if (candEff) {
          const compat = checkEffectCompatibility(candEff, allowedErrors, allowedRequirements);
          if (!compat.compatible) return { ok: false as const };
          if (!targetEff && target._tag !== "TVar") return { ok: false as const };
          const trial = yield* Effect.result(
            targetEff
              ? unify(candEff.success, targetEff.success, originOf(hole.expr, "hole-candidate"))
              : unify(candidate, target, originOf(hole.expr, "hole-candidate")),
          );
          const trialSubst = yield* Ref.get(ctx.subst);
          yield* Ref.set(ctx.subst, subst);
          return trial._tag === "Success"
            ? { ok: true as const, compat, trialSubst }
            : { ok: false as const };
        }
        const trial = yield* Effect.result(
          unify(candidate, target, originOf(hole.expr, "hole-candidate")),
        );
        const trialSubst = yield* Ref.get(ctx.subst);
        yield* Ref.set(ctx.subst, subst);
        return trial._tag === "Success"
          ? {
              ok: true as const,
              compat: { compatible: true, confidence: "safe" as const, obligations: [] },
              trialSubst,
            }
          : { ok: false as const };
      });

    const candidates: string[] = [];
    const repairs: RepairPlan[] = [];
    let truncated = false;

    // Stage 2a: Exact binding fits (always deterministic; bounded by MAX_CANDIDATES).
    for (const binding of usableBindings) {
      const candidate = yield* instantiate(binding.scheme);
      const match = yield* tryMatchType(candidate);
      if (match.ok) {
        if (candidates.length >= MAX_CANDIDATES) {
          truncated = true;
          break;
        }
        candidates.push(binding.name);
        if (repairs.length < MAX_REPAIRS) {
          repairs.push({
            id: `${goalId}:fit:${binding.name}`,
            title: `Replace ${holeName} with ${binding.name}`,
            confidence: match.compat.confidence,
            ...(sourceDigest ? { sourceDigest } : {}),
            edits: [{ span: editSpan, newText: binding.name }],
            ...(match.compat.obligations.length > 0
              ? { obligations: match.compat.obligations }
              : {}),
          });
        } else {
          truncated = true;
        }
      }
    }

    // Stage 2b: Closed record skeleton.
    if (repairs.length < MAX_REPAIRS && Date.now() - startMs <= MAX_SEARCH_MS) {
      const recordSkeleton = buildRecordSkeleton(target, nominalRecords);
      if (recordSkeleton) {
        repairs.push({
          id: `${goalId}:skeleton:record`,
          title: `Insert record skeleton for ${expected}`,
          confidence: "likely",
          ...(sourceDigest ? { sourceDigest } : {}),
          edits: [{ span: editSpan, newText: recordSkeleton }],
          obligations: ["fill nested holes"],
        });
      }
    }

    // Stage 2c: Exhaustive closed-constructor match skeletons on local/scope bindings.
    let matchSkeletonCount = 0;
    for (const binding of localOrScopeBindings) {
      if (matchSkeletonCount >= MAX_MATCH_SKELETONS || repairs.length >= MAX_REPAIRS) break;
      if (constructorToType.has(binding.rawName) || constructorToType.has(binding.name)) continue;
      if (Date.now() - startMs > MAX_SEARCH_MS) {
        truncated = true;
        break;
      }
      const scrutineeType = applyType(subst, binding.scheme.type);
      const skeleton = buildMatchSkeleton(binding.name, scrutineeType, adtRegistry);
      if (skeleton) {
        matchSkeletonCount++;
        repairs.push({
          id: `${goalId}:skeleton:match:${binding.name}`,
          title: `Match on ${binding.name}`,
          confidence: "speculative",
          ...(sourceDigest ? { sourceDigest } : {}),
          edits: [{ span: editSpan, newText: skeleton }],
          obligations: ["fill nested match arm holes"],
        });
      }
    }

    // Stage 3: Bounded 1-step function/service application plans (depth = 1, zero host calls).
    let appPlans = 0;
    let appTrials = 0;
    for (const binding of usableBindings) {
      if (appPlans >= MAX_APP_PLANS || repairs.length >= MAX_REPAIRS) break;
      if (appTrials >= MAX_APP_TRIALS || Date.now() - startMs > MAX_SEARCH_MS) {
        truncated = true;
        break;
      }
      const instantiated = yield* instantiate(binding.scheme);
      const fnParts = peelFunctionParams(instantiated);
      if (!fnParts) continue;
      appTrials++;
      const retMatch = yield* tryMatchType(fnParts.ret);
      if (!retMatch.ok) continue;

      const argTexts: string[] = [];
      let hasHoleArg = false;
      for (let i = 0; i < fnParts.params.length; i++) {
        const paramType = applyType(retMatch.trialSubst, fnParts.params[i]!);
        const matchingLocals: string[] = [];
        for (const local of localOrScopeBindings) {
          if (local.name === binding.name) continue;
          const localType = yield* instantiate(local.scheme);
          const argTrial = yield* Effect.result(
            unify(localType, paramType, originOf(hole.expr, "hole-app-arg")),
          );
          yield* Ref.set(ctx.subst, subst);
          if (argTrial._tag === "Success") {
            matchingLocals.push(local.name);
            if (matchingLocals.length > 1) break;
          }
        }
        if (matchingLocals.length === 1) {
          argTexts.push(matchingLocals[0]!);
        } else {
          hasHoleArg = true;
          argTexts.push(`?arg${i + 1}`);
        }
      }

      const callText = `(${binding.name} ${argTexts.join(" ")})`;
      const obligations = [
        ...(hasHoleArg ? ["fill nested holes"] : []),
        ...retMatch.compat.obligations,
      ];
      const confidence: RepairConfidence =
        !hasHoleArg && retMatch.compat.confidence === "safe" ? "likely" : "speculative";

      appPlans++;
      repairs.push({
        id: `${goalId}:apply:${binding.name}`,
        title: `Apply ${callText}`,
        confidence,
        ...(sourceDigest ? { sourceDigest } : {}),
        edits: [{ span: editSpan, newText: callText }],
        ...(obligations.length > 0 ? { obligations } : {}),
      });
    }

    const details: TypedHoleDiagnosticDetails = {
      name: holeName,
      expected,
      candidates,
      goalId,
      ...(sourceDigest ? { sourceDigest } : {}),
      allowedErrors,
      allowedRequirements,
      bindings: reportedBindings,
      truncated,
    };

    yield* ctx.addDiagnostic({
      code: "typecheck/hole",
      severity: "error",
      source: "hm",
      span: hole.expr.span,
      message: `Hole ${holeName} needs ${expected}; candidates: ${candidates.length ? candidates.join(", ") : "none"}`,
      details: { ...details },
      ...(authoredTokenMatches && repairs.length > 0 ? { repairs } : {}),
    });
  }
  yield* Ref.set(ctx.holes, []);
});
