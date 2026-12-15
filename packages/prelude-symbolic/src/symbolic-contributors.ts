import {
  bootstrapFromSources, elaborateProgram, type BootstrapOptions,
  type BootstrappedPrelude, type ElaboratedDeclaration,
} from "@forma-language/core/descriptor";
import type { Diagnostic, Span } from "@forma-language/core/diagnostic";
import { preludeSource as corePreludeSource } from "@forma-language/core/preludes";
import { parse, toSExprMany, type SExpr } from "@forma-language/core/reader";
import { preludeSource as defaultSymbolicSource } from "./prelude-source.js";
import { makeDiag, spanFromLoc } from "./symbolic-diagnostics.js";
import type {
  ContributedObligationSpec, MissingSemantics, SymbolicPreludeContributor, SymbolicPreludeInput,
} from "./symbolic-types.js";

export interface ElaborateSymbolicOptions {
  readonly sourceId?: string | undefined;
  readonly prelude?: BootstrappedPrelude | undefined;
  /**
   * Consumer preludes that can define domain `form`s emitting `SymbolicProve` /
   * `SymbolicSolve` IR payloads, supply shared `type`/`define` helpers, or
   * programmatically contribute obligations with preserved authored spans.
   */
  readonly preludes?: readonly (SymbolicPreludeInput | BootstrappedPrelude)[] | undefined;
  /**
   * Extract Forma code from fenced Markdown blocks and remap all obligation and
   * diagnostic spans back to exact Markdown line/column coordinates.
   * Defaults to auto-detecting `.md` / `.markdown` via `sourceId`.
   */
  readonly markdown?: boolean | undefined;
  /**
   * Explicit missing-fact comparison semantics (`"mismatch"` or `"three-valued"`).
   * Intentionally has NO silent default: comparing a nullable/optional fact
   * without specifying `:missing-semantics` produces `symbolic/missing-semantics-required`.
   */
  readonly missingSemantics?: MissingSemantics | undefined;
}

export function bootstrapSymbolicPrelude(
  symbolicSource: string = defaultSymbolicSource,
  options: BootstrapOptions = {},
): BootstrappedPrelude {
  return bootstrapFromSources(
    corePreludeSource("compiler.lisp"),
    symbolicSource,
    options,
  );
}

export interface ParsedObligationSlots {
  readonly kind: "prove" | "solve";
  readonly name: string;
  readonly description?: string | undefined;
  readonly missingSemantics?: MissingSemantics | undefined;
  readonly vars?: SExpr | undefined;
  readonly when?: SExpr | undefined;
  readonly holds?: SExpr | undefined;
  readonly where?: SExpr | undefined;
  readonly span: Span;
}

export function parseMissingSemanticsExpr(
  expr: SExpr,
  sourceId: string,
  diagnostics: Diagnostic[],
): MissingSemantics | undefined {
  if (expr._tag === "Sym" && (expr.name === ":mismatch" || expr.name === "mismatch")) {
    return "mismatch";
  }
  if (expr._tag === "Sym" && (expr.name === ":three-valued" || expr.name === "three-valued")) {
    return "three-valued";
  }
  if (expr._tag === "Str" && (expr.value === "mismatch" || expr.value === "three-valued")) {
    return expr.value;
  }
  diagnostics.push(
    makeDiag(
      "symbolic/invalid-binding",
      "Expected :missing-semantics to be :mismatch or :three-valued.",
      spanFromLoc(expr.loc, sourceId),
    ),
  );
  return undefined;
}

function isBootstrappedPrelude(value: unknown): value is BootstrappedPrelude {
  return (
    typeof value === "object" &&
    value !== null &&
    "descriptions" in value &&
    "elaboration" in value
  );
}

function parseSlotExpr(
  value: SExpr | string,
  slotSourceId: string,
): SExpr | undefined {
  if (typeof value !== "string") return value;
  const parsed = parse(value);
  if (parsed.errors.length > 0) return undefined;
  const exprs = toSExprMany(parsed.redTree, slotSourceId);
  return exprs.length === 1 ? exprs[0] : undefined;
}

function slotsFromDeclaration(
  decl: ElaboratedDeclaration,
  sourceId: string,
  diagnostics: Diagnostic[],
): ParsedObligationSlots | undefined {
  const payload = decl.payload;
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return undefined;
  }
  const kindRaw = (payload as Record<string, unknown>).kind;
  const kind =
    kindRaw === "SymbolicProve"
      ? "prove"
      : kindRaw === "SymbolicSolve"
        ? "solve"
        : undefined;
  if (!kind) return undefined;

  const holes = decl.syntax.holes;
  const nameHole = holes.name?.[0]?.expression;
  const nameFromPayload = (payload as Record<string, unknown>).name;
  const name =
    typeof nameFromPayload === "string"
      ? nameFromPayload
      : nameHole?._tag === "Sym"
        ? nameHole.name
        : undefined;
  if (!name) {
    diagnostics.push(
      makeDiag(
        "symbolic/invalid-binding",
        `Consumer prelude form '${decl.formName}' emitted ${kindRaw} without a symbol name.`,
        decl.span,
      ),
    );
    return undefined;
  }

  const descFromPayload = (payload as Record<string, unknown>).description;
  const description = typeof descFromPayload === "string" ? descFromPayload : undefined;
  const msRaw = (payload as Record<string, unknown>)["missing-semantics"] ??
    (payload as Record<string, unknown>).missingSemantics;
  const msHole = holes["missing-semantics"]?.[0]?.expression ?? holes.missingSemantics?.[0]?.expression;
  let missingSemantics: MissingSemantics | undefined;
  if (msRaw === "mismatch" || msRaw === ":mismatch") missingSemantics = "mismatch";
  else if (msRaw === "three-valued" || msRaw === ":three-valued") missingSemantics = "three-valued";
  else if (msHole) {
    missingSemantics = parseMissingSemanticsExpr(msHole, sourceId, diagnostics);
    if (!missingSemantics) return undefined;
  }
  const vars = holes.vars?.[0]?.expression;
  const when = holes.when?.[0]?.expression;
  const holds = holes.holds?.[0]?.expression;
  const where = holes.where?.[0]?.expression;

  if (!vars) {
    diagnostics.push(
      makeDiag(
        "symbolic/invalid-binding",
        `(${decl.formName} ${name} ...) requires a :vars map.`,
        decl.span,
      ),
    );
    return undefined;
  }
  if (kind === "prove" && !holds) {
    diagnostics.push(
      makeDiag(
        "symbolic/invalid-binding",
        `(${decl.formName} ${name} ...) requires a :holds clause.`,
        decl.span,
      ),
    );
    return undefined;
  }
  if (kind === "solve" && !where) {
    diagnostics.push(
      makeDiag(
        "symbolic/invalid-binding",
        `(${decl.formName} ${name} ...) requires a :where clause.`,
        decl.span,
      ),
    );
    return undefined;
  }

  return {
    kind,
    name,
    description,
    missingSemantics,
    vars,
    when,
    holds,
    where,
    span: { ...decl.span, sourceId: decl.span.sourceId || sourceId },
  };
}

function slotsFromContributed(
  spec: ContributedObligationSpec,
  sourceId: string,
  diagnostics: Diagnostic[],
): ParsedObligationSlots | undefined {
  const slotSourceId = `<contributed:${spec.name}>`;
  const span: Span = spec.span ?? { sourceId, startOffset: 0, endOffset: 0 };
  const vars = parseSlotExpr(spec.vars, slotSourceId);
  if (!vars) {
    diagnostics.push(
      makeDiag(
        "symbolic/invalid-binding",
        `Contributed obligation '${spec.name}' has invalid :vars syntax.`,
        span,
      ),
    );
    return undefined;
  }
  const when = spec.when !== undefined ? parseSlotExpr(spec.when, slotSourceId) : undefined;
  const holds = spec.holds !== undefined ? parseSlotExpr(spec.holds, slotSourceId) : undefined;
  const where = spec.where !== undefined ? parseSlotExpr(spec.where, slotSourceId) : undefined;
  if (spec.when !== undefined && !when) {
    diagnostics.push(makeDiag(
      "symbolic/invalid-binding",
      `Contributed obligation '${spec.name}' has invalid :when syntax.`,
      span,
    ));
    return undefined;
  }
  if (spec.kind === "prove" && !holds) {
    diagnostics.push(
      makeDiag(
        "symbolic/invalid-binding",
        `Contributed prove obligation '${spec.name}' requires a :holds clause.`,
        span,
      ),
    );
    return undefined;
  }
  if (spec.kind === "solve" && !where) {
    diagnostics.push(
      makeDiag(
        "symbolic/invalid-binding",
        `Contributed solve obligation '${spec.name}' requires a :where clause.`,
        span,
      ),
    );
    return undefined;
  }
  return {
    kind: spec.kind,
    name: spec.name,
    description: spec.description,
    missingSemantics: spec.missingSemantics,
    vars,
    when,
    holds,
    where,
    span,
  };
}

export function collectContributions(
  exprs: readonly SExpr[],
  codeSource: string,
  sourceId: string,
  options: ElaborateSymbolicOptions,
  diagnostics: Diagnostic[],
) {
  // Collect consumer prelude sources, bootstrapped preludes, and programmatic contributors.
  const preludeSources: string[] = [];
  const contributors: SymbolicPreludeContributor[] = [];
  let customBootstrapped: BootstrappedPrelude | undefined = options.prelude;

  for (const entry of options.preludes ?? []) {
    if (typeof entry === "string") {
      preludeSources.push(entry);
    } else if (isBootstrappedPrelude(entry)) {
      customBootstrapped = entry;
      if (entry.sources) {
        preludeSources.push(...entry.sources);
      }
    } else {
      contributors.push(entry);
      if (entry.source) {
        preludeSources.push(entry.source);
      }
    }
  }

  const prelude =
    preludeSources.length > 0
      ? bootstrapFromSources(
          corePreludeSource("compiler.lisp"),
          defaultSymbolicSource,
          ...preludeSources,
        )
      : (customBootstrapped ?? bootstrapSymbolicPrelude());

  // Extract pure (type ...) and (define ...) helpers from consumer prelude sources.
  const preludeModuleExprs: SExpr[] = [];
  for (let i = 0; i < preludeSources.length; i++) {
    const pSrc = preludeSources[i]!;
    try {
      const pParsed = parse(pSrc);
      const pExprs = toSExprMany(pParsed.redTree, `prelude:${i}`);
      for (const e of pExprs) {
        if (
          e._tag === "List" &&
          e.items.length >= 3 &&
          e.items[0]?._tag === "Sym" &&
          (e.items[0].name === "type" || e.items[0].name === "define")
        ) {
          preludeModuleExprs.push(e);
        }
      }
    } catch {
      // Ignore unparseable prelude snippets; descriptor bootstrap reports errors.
    }
  }

  // Recognize custom prelude forms via descriptor elaboration and collect contributed slots.
  const extraSlots: ParsedObligationSlots[] = [];
  const consumedCustomExprSpans = new Set<string>();
  const customFormNames = new Set<string>();
  for (const desc of prelude.descriptions.list()) {
    if (desc.name !== "prove" && desc.name !== "solve") {
      customFormNames.add(desc.name);
    }
  }

  if (preludeSources.length > 0 || options.prelude !== undefined) {
    try {
      const elabResult = elaborateProgram(codeSource, { prelude, sourceId });
      for (const decl of elabResult.declarations) {
        if (decl.formName === "prove" || decl.formName === "solve") continue;
        const slots = slotsFromDeclaration(decl, sourceId, diagnostics);
        if (slots) {
          extraSlots.push(slots);
          consumedCustomExprSpans.add(`${decl.span.startOffset}:${decl.span.endOffset}`);
        }
      }
    } catch {
      // Fall through; structural errors are reported below.
    }
  }

  for (const contributor of contributors) {
    if (!contributor.contribute) continue;
    const contributed = contributor.contribute(exprs, { sourceId, source: codeSource });
    for (const spec of contributed) {
      const slots = slotsFromContributed(spec, sourceId, diagnostics);
      if (slots) {
        extraSlots.push(slots);
        if (spec.span) {
          consumedCustomExprSpans.add(`${spec.span.startOffset}:${spec.span.endOffset}`);
        }
      }
    }
  }

  // Filter out consumed custom prelude forms so HM typechecking / replay only sees valid Forma defs.
  const filteredUserExprs = exprs.filter((expr) => {
    if (consumedCustomExprSpans.has(`${expr.loc.start}:${expr.loc.end}`)) {
      return false;
    }
    if (
      expr._tag === "List" &&
      expr.items[0]?._tag === "Sym" &&
      customFormNames.has(expr.items[0].name) &&
      expr.items[0].name !== "type" &&
      expr.items[0].name !== "define" &&
      expr.items[0].name !== "service" &&
      expr.items[0].name !== ":" &&
      expr.items[0].name !== "prove" &&
      expr.items[0].name !== "solve"
    ) {
      return false;
    }
    return true;
  });

  const combinedExprs: readonly SExpr[] = [...preludeModuleExprs, ...filteredUserExprs];

  return {
    combinedExprs, extraSlots, prelude,
    hasCustomPrelude: preludeSources.length > 0 || options.prelude !== undefined,
  };
}
