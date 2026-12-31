import { effectLibraryAdapter, hasEffectLibraries, moduleExtensions, ordinaryEffectGraph } from "../effect-system/modules.js";
import { descriptorFormAdapter, linkModuleSystem, type LinkedSystemResult } from "./linker.js";
import { head, name } from "../surface/effect.js";
import { diagnosticLocator } from "../diagnostic/locations.js";
import { Effect, Layer, Ref } from "effect";
import { inferProgram } from "../type/infer-program.js";
import { hasHoles } from "../type/holes.js";
import {
  makeOwnedInferContext,
  InferContext,
  type CapturedKernelUnit,
  type EvidenceMap,
  type MakeInferContextOptions,
  type NodeTypeMap,
} from "../type/context.js";
import { readZonkedEvidenceMap } from "../type/typeclass.js";
import { lowerProgram } from "../type/lower.js";
import { resetNodeIds, type CoreExpr } from "../type/core-expr.js";
import { unifiedFormProvider } from "../type/unified-form-provider.js";
import { printSExpr } from "../evaluator/kvalue-to-source.js";
import { applyType, type TypeEnv } from "../type/substitution.js";
import { collectNodes, type TypedSpan } from "../lsp/hm-lsp.js";
import { showType, type Scheme, type Type } from "../type/types.js";
import type { Diagnostic } from "../diagnostic/diagnostic.js";
import { diagnosticFromUnknown } from "../diagnostic/diagnostic.js";
import { computeSourceDigest } from "../diagnostic/repair.js";
import type { ModuleGraph, ModuleInterface, ResolvedModule } from "./graph.js";
import { analyzeMechanicsSources, type MechanicsAnalysis } from "../mechanics/analysis.js";
import type { CheckedMechanicsDeclarations } from "../mechanics/checked.js";
import { inferredModuleSignatures } from "./signatures.js";
import { schemeSyntax } from "./signatures.js";
import type { SExpr } from "../reader/types.js";
import { ModuleError } from "./graph.js";
import { moduleFormProvider } from "./compile-time.js";

export type CheckedModuleInterface = ModuleInterface;
export interface ModuleCheckOptions extends MakeInferContextOptions {
  readonly coreExpressions?: readonly SExpr[];
  /** Editor analysis retains types and continues after a failing top-level form. */
  readonly editor?: boolean;
  /** Optional opt-in callback receiving lowered core + zonked nodeTypes when checking succeeds (used by `forma check --kernel`). */
  readonly onKernelInputs?: ((units: readonly CapturedKernelUnit[]) => void) | undefined;
}
export interface ModuleCheckResult {
  readonly ok: boolean;
  readonly interfaces: readonly CheckedModuleInterface[];
  readonly diagnostics: readonly Diagnostic[];
  readonly environments: ReadonlyMap<string, ReadonlyMap<string, Scheme>>;
  readonly results: ReadonlyMap<string, Type>;
  readonly mechanics?: CheckedMechanicsDeclarations;
  readonly resultDisplays?: ReadonlyMap<string, string>;
  readonly typedSpans: ReadonlyMap<string, readonly TypedSpan[]>;
  /** Linked artifact and system graph output when a library adapter applies. */
  readonly linked?: LinkedSystemResult;
}
const HOOK_OPTIONS = [":check", ":type", ":scope", ":emit", ":graph", ":infer-fn"] as const;
const NON_RUNTIME_HEADS = new Set(["form", "type", "macro", "class", "error", "service", "layer", ":", "lattice"]);

function declHeaderAndBody(e: SExpr): { readonly header: SExpr; readonly bodyIndex: number } | undefined {
  if (e._tag !== "List") return undefined;
  const qualified =
    head(e) === "type" &&
    e.items.length === 4 &&
    (name(e.items[1]) === ":linear" || name(e.items[1]) === ":affine");
  const header = e.items[qualified ? 2 : 1];
  return header ? { header, bodyIndex: qualified ? 3 : 2 } : undefined;
}

function declHeaderSymbol(e: SExpr): string | undefined {
  const info = declHeaderAndBody(e);
  if (!info) return undefined;
  const { header } = info;
  return header._tag === "Sym"
    ? header.name
    : header._tag === "List" && header.items[0]?._tag === "Sym"
      ? header.items[0].name
      : undefined;
}

/** Top-level `define`s reachable only from `form` hooks and never from runtime roots. */
function hookOnlyDefines(module: ResolvedModule): ReadonlySet<string> {
  const localDefines = new Map<string, SExpr>();
  const forms: SExpr[] = [];
  for (const e of module.expressions) {
    const h = head(e);
    if (h === "define" && e._tag === "List" && name(e.items[1])) localDefines.set(name(e.items[1])!, e);
    else if (h === "form") forms.push(e);
  }
  if (!localDefines.size || !forms.length) return new Set();
  const collectRefs = (e: SExpr, out: Set<string>): void => {
    if (e._tag === "Sym") out.add(e.name.split(".")[0]!);
    else if (e._tag === "Map") e.pairs.forEach(([k, v]) => { collectRefs(k, out); collectRefs(v, out); });
    else if (e._tag === "List" && ["quote", "quasiquote"].includes(head(e) ?? "")) return;
    else if (e._tag === "List" || e._tag === "Vector" || e._tag === "Set") e.items.forEach(item => collectRefs(item, out));
  };
  const defineRefs = (sym: string): Set<string> => {
    const refs = new Set<string>();
    const expr = localDefines.get(sym);
    if (expr?._tag === "List") expr.items.slice(2).forEach(item => collectRefs(item, refs));
    refs.delete(sym);
    return refs;
  };
  const close = (roots: Iterable<string>): Set<string> => {
    const visited = new Set<string>();
    const queue = [...roots];
    while (queue.length) {
      const current = queue.pop()!;
      if (visited.has(current) || !localDefines.has(current)) continue;
      visited.add(current);
      for (const next of defineRefs(current)) if (localDefines.has(next) && !visited.has(next)) queue.push(next);
    }
    return visited;
  };
  const hookRoots = new Set<string>();
  for (const formExpr of forms) {
    const formSym = formExpr._tag === "List" && formExpr.items[1]?._tag === "List" ? name(formExpr.items[1].items[0]) : undefined;
    const spec = formSym ? module.compileTime?.forms.get(formSym)?.descriptor.surface : undefined;
    if (!spec) continue;
    const refs = new Set<string>();
    collectRefs(spec.body, refs);
    for (const key of HOOK_OPTIONS) {
      const opt = spec.options.get(key);
      if (opt) collectRefs(opt, refs);
    }
    for (const r of refs) if (!spec.holes.has(r) && localDefines.has(r)) hookRoots.add(r);
  }
  const hookReachable = close(hookRoots);
  if (!hookReachable.size) return new Set();
  const runtimeRoots = new Set<string>();
  for (const exp of module.interface.exports) {
    if (exp.identity.moduleId === module.id && exp.kind === "value" && localDefines.has(exp.symbol))
      runtimeRoots.add(exp.symbol);
  }
  for (const sym of localDefines.keys()) if (!hookReachable.has(sym)) runtimeRoots.add(sym);
  for (const e of module.expressions) {
    const h = head(e);
    if (!h || NON_RUNTIME_HEADS.has(h)) continue;
    if (h === "define") continue;
    const refs = new Set<string>();
    collectRefs(e, refs);
    for (const r of refs) if (localDefines.has(r)) runtimeRoots.add(r);
  }
  const runtimeReachable = close(runtimeRoots);
  return new Set([...hookReachable].filter(sym => !runtimeReachable.has(sym)));
}

/** Check each lexical module separately, sharing only resolved dependency types. */
export function checkModuleGraph(
  graph: ModuleGraph,
  options: ModuleCheckOptions = {},
): ModuleCheckResult {
  if (hasEffectLibraries(graph)) {
    const ordinary = checkModuleGraph(ordinaryEffectGraph(graph), options);
    if (!ordinary.ok) return ordinary;
    const linked = linkModuleSystem(graph, [effectLibraryAdapter], { environments: ordinary.environments })!;
    if (options.onKernelInputs && linked.ok) {
      const skipped: NonNullable<CapturedKernelUnit["skippedConstructs"]>[number][] = [];
      for (const module of graph.modules) {
        const forms = new Set(moduleExtensions(module).flatMap((ext) => ext.forms));
        for (const expr of module.expressions) {
          const h = head(expr);
          if (h && forms.has(h)) {
            skipped.push({
              construct: h,
              ...(expr._tag === "List" && name(expr.items[1]) ? { name: name(expr.items[1]) } : {}),
              reason: `Effect library form '${h}' is checked by an adapter outside the kernel core IR.`,
              span: { start: expr.loc.start, end: expr.loc.end, sourceId: module.id },
            });
          }
        }
      }
      if (skipped.length > 0) {
        options.onKernelInputs([{ sourceId: graph.entry, core: [], nodeTypes: new Map(), skippedConstructs: skipped }]);
      }
    }
    return { ...ordinary, ok: linked.ok, interfaces: graph.modules.map(m => m.interface), diagnostics: linked.diagnostics, linked };
  }
  const environments = new Map<string, TypeEnv>(),
    results = new Map<string, Type>(),
    typedSpans = new Map<string, readonly TypedSpan[]>(),
    diagnostics: Diagnostic[] = [];
  const capturedCores: CoreExpr[] = [];
  const capturedExprSourceIds = new Map<string, string>();
  let capturedNodeTypes: NodeTypeMap | undefined;
  let capturedEvidence: EvidenceMap | undefined;
  const expandedModules = graph.modules.map(module => ({ ...module,
    expressions: module.compileTime?.expand(module.expressions) ?? module.expressions }));
  const routing = analyzeMechanicsSources(expandedModules.map(m => ({sourceId: m.id, source: m.source, expressions: m.expressions})));
  let mechanics: MechanicsAnalysis | undefined;
  let current: ResolvedModule | undefined;
  try {
    Effect.runSync(
      Effect.gen(function* () {
        // Annotations stay private across the modules checked in this operation.
        const ctx = yield* makeOwnedInferContext(options);
        let coreEnvironment: TypeEnv = new Map();
        if (options.coreExpressions?.length) {
          const expressions = options.coreExpressions;
          const provider = unifiedFormProvider(
            expressions.map(printSExpr).join("\n"),
            expressions,
          );
          yield* Effect.provide(
            inferProgram(
              lowerProgram(expressions, provider),
              coreEnvironment,
              provider,
              expressions,
              (env) => {
                coreEnvironment = env;
              },
            ),
            Layer.succeed(InferContext, ctx),
          );
        }
        const coreClasses = new Map(yield* Ref.get(ctx.classRegistry));
        const coreInstances = new Map(yield* Ref.get(ctx.instanceRegistry));
        resetNodeIds();
        for (const module of expandedModules) {
          current = module;
          // Compile-time dictionaries are lexical too. Imported nominal metadata
          // stays available by identity, but a sibling's private instances do not.
          yield* Ref.set(ctx.classRegistry, new Map(coreClasses));
          yield* Ref.set(ctx.instanceRegistry, new Map(coreInstances));
          yield* Ref.set(ctx.pendingConstraints, []);
          const initial = new Map(coreEnvironment);
          const imported = [
            ...module.imports.values(),
            ...module.namespaceImports,
            ...module.interface.exports.filter(
              (b) => b.identity.moduleId !== module.id,
            ),
          ];
          const allowed = new Set(
            imported.flatMap((b) => [
              b.symbol,
              `__type/${b.symbol}`,
              `__type-kind/${b.symbol}`,
              `__constructor/${b.symbol}`,
              ...b.constructors.flatMap((c) => [
                `${b.symbol}.${c}`,
                `__constructor/${b.symbol}.${c}`,
              ]),
            ]),
          );
          for (const dependency of module.dependencies)
            for (const [symbol, scheme] of environments.get(dependency) ?? []) {
              if (allowed.has(symbol)) initial.set(symbol, scheme);
            }
          const source = module.expressions.map(printSExpr).join("\n");
          const hookOnly = hookOnlyDefines(module);
          const expressions = module.expressions.filter(e => {
            if (routing?.owned.has(e)) return false;
            if (!hookOnly.size) return true;
            const h = head(e);
            if ((h === "define" || h === ":") && e._tag === "List" && name(e.items[1]) && hookOnly.has(name(e.items[1])!))
              return false;
            return true;
          });
          const referenced = new Set<string>();
          const references = (e: SExpr): void => {
            if (e._tag === "Sym") referenced.add(e.name.split(".")[0]!);
            else if (e._tag === "Map")
              e.pairs.forEach(([k, v]) => {
                references(k);
                references(v);
              });
            else if (e._tag === "List" || e._tag === "Vector")
              e.items.forEach(references);
          };
          expressions.forEach(references);
          // Only expansion can introduce these compiler-owned identities; authored
          // private names were rejected during resolution.
          for (const owner of graph.modules)
            if (owner.id !== module.id)
              for (const binding of owner.bindings.values())
                if (referenced.has(binding.symbol)) {
                  const scheme = environments
                    .get(owner.id)
                    ?.get(binding.symbol);
                  if (scheme) initial.set(binding.symbol, scheme);
                }
          const provider = module.compileTime
            ? moduleFormProvider(module.compileTime)
            : unifiedFormProvider(source, expressions);
          // Mangled type names are unique across the graph, so every other
          // module's types and signatures can inform implicit Option filling.
          const contextTypes = graph.modules.flatMap((owner) =>
            owner.id === module.id
              ? []
              : owner.expressions.filter((e) => e._tag === "List" && e.items[0]?._tag === "Sym" && ["type", ":"].includes(e.items[0].name)),
          );
          const core = lowerProgram(expressions, provider, {
            includePrelude: false,
            contextTypes,
            ...(module.compileTime ? { types: module.compileTime.types } : {}),
          });
          const result = yield* Effect.provide(
            inferProgram(
              core,
              initial,
              provider,
              expressions,
              (env) => environments.set(module.id, env),
              options.editor || hasHoles(core)
                ? {
                    onFormError: (error) =>
                      Effect.sync(() => {
                        diagnostics.push(
                          diagnosticFromUnknown(error, "typecheck", module.id),
                        );
                      }),
                  }
                : {},
            ),
            Layer.succeed(InferContext, {
              ...ctx,
              sourceId: module.id,
              sourceText: module.source,
              sourceDigest: computeSourceDigest(module.source),
            }),
          );
          results.set(module.id, result);
          if (options.onKernelInputs) {
            for (const expr of core) capturedExprSourceIds.set(expr.id, module.id);
            capturedCores.push(...core);
          }
          if (options.editor) {
            const substitution = yield* Ref.get(ctx.subst);
            const recorded = yield* Ref.get(ctx.nodeTypes);
            typedSpans.set(
              module.id,
              core.flatMap(collectNodes).flatMap((node) => {
                const inferred = recorded.get(node.id);
                if (!inferred) return [];
                const type = applyType(substitution, inferred);
                return [
                  {
                    id: node.id,
                    span: node.span,
                    type,
                    typeString: showType(type),
                    code: module.source.slice(node.span.start, node.span.end),
                    exprTag: node._tag,
                  },
                ];
              }),
            );
          }
          for (const d of yield* Ref.get(ctx.diagnostics))
            diagnostics.push({
              code: d.code ?? "typecheck/diagnostic",
              ...(d.details ? {details:d.details} : {}),
              ...(d.help ? {help:d.help} : {}),
              ...(d.related ? {related:d.related} : {}),
              ...(d.fix ? {fix:d.fix} : {}),
              ...(d.repairs ? {repairs:d.repairs} : {}),
              severity: d.severity,
              message: d.message,
              phase: "typecheck",
              ...(d.span
                ? {
                    span: {
                      sourceId: module.id,
                      startOffset: d.span.start,
                      endOffset: d.span.end,
                    },
                  }
                : {}),
            });
          yield* Ref.set(ctx.diagnostics, []);
        }
        if (options.onKernelInputs) {
          const finalSubst = yield* Ref.get(ctx.subst);
          const rawNodeTypes = yield* Ref.get(ctx.nodeTypes);
          const hasSubst =
            finalSubst.tvars.size > 0 || finalSubst.rvars.size > 0 || finalSubst.evars.size > 0;
          capturedNodeTypes = hasSubst
            ? new Map([...rawNodeTypes].map(([id, t]) => [id, applyType(finalSubst, t)]))
            : new Map(rawNodeTypes);
          capturedEvidence = yield* readZonkedEvidenceMap(ctx, finalSubst);
        }
        for (const module of graph.modules)
          for (const binding of module.interface.exports) {
            const scheme = environments
              .get(binding.identity.moduleId)
              ?.get(binding.symbol);

            const references = new Set<string>();
            const visit = (v: unknown): void => {
              if (Array.isArray(v)) v.forEach(visit);
              else if (v && typeof v === "object") {
                if (
                  "_tag" in v &&
                  (v._tag === "Sym" || v._tag === "TCon") &&
                  "name" in v &&
                  typeof v.name === "string"
                )
                  references.add(v.name.split(".")[0]!);
                Object.values(v).forEach(visit);
              }
            };
            if (scheme) visit(scheme.type);
            const annotation = graph.modules.find(m => m.id === binding.identity.moduleId)?.expressions.find(e =>
              e._tag === "List" && e.items[0]?._tag === "Sym" && e.items[0].name === ":" &&
              e.items[1]?._tag === "Sym" && e.items[1].name === binding.symbol);
            if (annotation?._tag === "List") visit(annotation.items[2]);
            if (["type", "class", "error", "service"].includes(binding.kind)) {
              const owner = graph.modules.find(
                (m) => m.id === binding.identity.moduleId,
              )!;
              const declaration = owner.expressions.find(
                (e) => declHeaderSymbol(e) === binding.symbol,
              );
              if (declaration?._tag === "List")
                visit(declaration.items.slice(declHeaderAndBody(declaration)!.bodyIndex));
            }
            for (const owner of graph.modules)
              for (const b of owner.bindings.values()) {
                if (
                  !["type", "class", "error", "service"].includes(b.kind) ||
                  !references.has(b.symbol) ||
                  owner.interface.exports.some((e) => e.symbol === b.symbol)
                )
                  continue;
                const expression = module.expressions.find(
                  (e) => declHeaderSymbol(e) === binding.symbol,
                );
                throw new ModuleError({
                  code: "module/private-type",
                  severity: "error",
                  phase: "typecheck",
                  message: `Public ${binding.name} exposes private type ${b.name} from ${owner.id}; export ${b.name} in its owning module.`,
                  ...(expression
                    ? {
                        span: {
                          sourceId: module.id,
                          startOffset: expression.loc.start,
                          endOffset: expression.loc.end,
                        },
                      }
                    : {}),
                });
              }
          }
      }),
    );
  } catch (error) {
    diagnostics.push(
      ...(error instanceof ModuleError
        ? error.diagnostics
        : [diagnosticFromUnknown(error, "typecheck", current?.id ?? graph.entry)]),
    );
  }
  if (routing) {
    try {
      mechanics = analyzeMechanicsSources(expandedModules.map(m => ({sourceId: m.id, source: m.source,
        expressions: inferredModuleSignatures(m, environments.get(m.id) ?? new Map()),
      })));
      if (mechanics) diagnostics.push(...mechanics.diagnostics);
    } catch (error) {
      diagnostics.push(diagnosticFromUnknown(error, "typecheck", current?.id ?? graph.entry));
    }
  }
  const syntax = (e: SExpr): import("./graph.js").ModuleTypeSyntax => {
    switch (e._tag) {
      case "Sym":
        return e.name;
      case "Num":
      case "Str":
      case "Bool":
        return e.value;
      case "Map":
        return {
          fields: e.pairs.map(([k, v]) => [syntax(k), syntax(v)] as const),
        };
      case "Error":
        return e.message;
      default:
        return e.items.map(syntax);
    }
  };
  const interfaces = graph.modules.map((module) => ({
    ...module.interface,
    exports: module.interface.exports.map((binding) => {
      const owner = graph.modules.find(
        (m) => m.id === binding.identity.moduleId,
      )!;
      const expression = owner.expressions.find(
        (e) => declHeaderSymbol(e) === binding.symbol,
      );
      const scheme = environments.get(owner.id)?.get(binding.symbol);
      if (
        expression?._tag === "List" &&
        ["type", "class", "error", "service"].includes(binding.kind)
      ) {
        const info = declHeaderAndBody(expression)!,
          header = info.header,
          variables =
            header?._tag === "List"
              ? header.items
                  .slice(1)
                  .flatMap((e) => (e._tag === "Sym" ? [e.name] : []))
              : [];
        const renamed = (e: SExpr): SExpr =>
          e._tag === "Sym" && variables.includes(e.name)
            ? { ...e, name: `a${variables.indexOf(e.name)}` }
            : e._tag === "Map"
              ? {
                  ...e,
                  pairs: e.pairs.map(([k, v]) => [k, renamed(v)] as const),
                }
              : e._tag === "List" || e._tag === "Vector"
                ? { ...e, items: e.items.map(renamed) }
                : e;
        const body =
          binding.kind === "service"
            ? { ...expression, items: expression.items.slice(2) }
            : expression.items[info.bodyIndex];
        return body
          ? {
              ...binding,
              scheme: {
                parameters: variables.map((_, i) => `a${i}`),
                type: syntax(renamed(body)),
              },
            }
          : binding;
      }
      if (!scheme && mechanics?.bindingTypes.has(binding.symbol)) {
        const signature = owner.expressions.find(e => e._tag === "List" && e.items[0]?._tag === "Sym" &&
          e.items[0].name === ":" && e.items[1]?._tag === "Sym" && e.items[1].name === binding.symbol);
        if (signature?._tag === "List" && signature.items[2]) {
          const variables = new Map<string, string>();
          const rename = (e: SExpr): SExpr => {
            if (e._tag === "Sym" && /^[a-z][A-Za-z0-9_]*$/.test(e.name) && !e.name.includes("__forma_")) {
              if (!variables.has(e.name)) variables.set(e.name, `a${variables.size}`);
              return {...e, name:variables.get(e.name)!};
            }
            if (e._tag === "Map") return {...e, pairs:e.pairs.map(([k,v]) => [k,rename(v)] as const)};
            if (e._tag === "List" || e._tag === "Vector") return {...e, items:e.items.map(rename)};
            return e;
          };
          const type = syntax(rename(signature.items[2]));
          return {...binding, scheme:{parameters:[...variables.values()], type}};
        }
      }
      if (
        !expression ||
        !scheme ||
        ["declaration", "form", "macro"].includes(binding.kind)
      )
        return binding;
      // The portable interface syntax names quantified variables by order, not engine IDs.
      const type = syntax(schemeSyntax(scheme, expression, false));
      const parameters = Array.from(
        {
          length:
            scheme.tvars.length + scheme.rvars.length + scheme.evars.length,
        },
        (_, i) => `a${i}`,
      );
      const compileOnly = JSON.stringify(type).includes('"Declaration"');
      return {
        ...binding,
        ...(!compileOnly ? { scheme: { parameters, type } } : {}),
        ...(binding.data
          ? { data: { ...binding.data, scheme: { parameters, type } } }
          : {}),
      };
    }),
  }));
  let linked: LinkedSystemResult | undefined;
  if (!diagnostics.some((d) => d.severity === "error")) {
    linked = linkModuleSystem(graph, [descriptorFormAdapter], { environments });
    if (linked) diagnostics.push(...linked.diagnostics);
  }
  if (options.onKernelInputs && !diagnostics.some((d) => d.severity === "error")) {
    const units: CapturedKernelUnit[] = [];
    if (capturedCores.length > 0 && capturedNodeTypes) {
      units.push({
        sourceId: graph.entry,
        core: capturedCores,
        exprSourceIds: capturedExprSourceIds,
        nodeTypes: capturedNodeTypes,
        ...(capturedEvidence ? { evidence: capturedEvidence } : {}),
      });
    }
    if (mechanics?.hmCore && mechanics.hmCore.length > 0 && mechanics.hmNodeTypes) {
      units.push({
        sourceId: graph.entry,
        core: mechanics.hmCore,
        nodeTypes: mechanics.hmNodeTypes,
      });
    }
    options.onKernelInputs(units);
  }
  return {
    ok: !diagnostics.some((d) => d.severity === "error"),
    interfaces,
    diagnostics: diagnostics.map(diagnosticLocator(id => graph.modules.find(module => module.id === id)?.source)),
    environments,
    results,
    typedSpans,
    ...(linked ? { linked } : {}),
    ...(mechanics ? { mechanics, resultDisplays: new Map(expandedModules.flatMap(m => {
      const last = m.expressions.at(-1);
      const display = last && routing?.owned.has(last) && last._tag === "List" && last.items[1]?._tag === "Sym"
        ? mechanics?.bindingTypes.get(last.items[1].name) : undefined;
      return display ? [[m.id, display] as const] : [];
    })) } : {}),
  };
}
export function moduleResultDisplay(
  check: ModuleCheckResult,
  id: string,
): string {
  const display = check.resultDisplays?.get(id);
  const type = check.results.get(id);
  return display ?? (type ? showType(type) : "Unit");
}
