import { Effect, Layer, Ref } from "effect";
import type { SExpr } from "../reader/types.js";
import type { CoreExpr } from "./core-expr.js";
import { InferContext, makeOwnedInferContext, type MakeInferContextOptions } from "./context.js";
import type { DSLTypeProvider } from "./dsl-provider.js";
import type { InferenceError } from "./errors.js";
import { hasHoles } from "./holes.js";
import { inferProgramAll } from "./infer.js";
import { applyType } from "./substitution.js";
import { readZonkedEvidenceMap } from "./typeclass.js";

/** One inference run owns this tree, its node identities and final substitution. */
export function checkLoweredProgram(
  coreExprs: readonly CoreExpr[],
  exprs: readonly SExpr[],
  dslProvider: DSLTypeProvider | undefined,
  options: MakeInferContextOptions,
) {
  return Effect.gen(function* () {
    const ctxService = yield* makeOwnedInferContext(options);
    const layer = Layer.succeed(InferContext, ctxService);

    const errors: InferenceError[] = [];
    const types = yield* Effect.provide(
      inferProgramAll(coreExprs, undefined, dslProvider, exprs, undefined, hasHoles(coreExprs) ? {
        onFormError: error => Effect.sync(() => void errors.push(error)),
      } : {}),
      layer,
    );
    const nodeTypes = yield* Ref.get(ctxService.nodeTypes);
    const diagnostics = [...(yield* Ref.get(ctxService.diagnostics))];
    if (errors.length && !diagnostics.some(d => d.code === "typecheck/hole")) return yield* Effect.fail(errors[0]!);
    for (const error of errors) diagnostics.push({
      code: typeof error.details.code === "string" ? error.details.code : "typecheck/type-mismatch",
      message: error.message, severity: "error", source: "hm", details: error.details,
      ...(error.origin?.span ? {span: error.origin.span} : {}),
      ...(error.fix ? {fix: error.fix} : {}),
      ...(error.repairs ? {repairs: error.repairs} : {}),
      ...(error.related ? {related: error.related} : {}),
    });

    const subst = yield* Ref.get(ctxService.subst);
    const hasSubst = subst.tvars.size > 0 || subst.rvars.size > 0 || subst.evars.size > 0;
    const zonkedNodeTypes = hasSubst
      ? new Map([...nodeTypes].map(([id, t]) => [id, applyType(subst, t)]))
      : new Map(nodeTypes);
    const evidence = yield* readZonkedEvidenceMap(ctxService, subst);
    return { core: coreExprs, types, nodeTypes: zonkedNodeTypes, evidence, diagnostics, subst };
  });
}
