/**
 * Miniature field-service rules prelude demonstrating downstream symbolic
 * verification via `SymbolicPreludeContributor` (`@forma-language/forma/verification`).
 *
 * Authors write `(policy <name> :when <expr> :effect <keyword>)` and
 * `(guarantee <name> :description <string> :when <expr> :requires <keyword>)`.
 * The contributor compiles each guarantee against the active policies under
 * `:missing-semantics :mismatch`, preserving each guarantee's authored span.
 */

const RULES_PRELUDE_SOURCE = `
(type SiteType (Union "commercial" "residential" "industrial"))
(type DispatchTier (Union "standard" "certified" "hazmat"))
(type CustomAttributes
  {:site_type (Optional (Nullable SiteType))
   :permit_verified (Optional (Nullable Bool))})
(type Job
  {:custom_attributes CustomAttributes
   :dispatch_tier DispatchTier})

(type PolicyRuleIR
  {:kind "PolicyRule"
   :name Symbol
   :when RuntimeExpr
   :effect Keyword})

(type GuaranteeRuleIR
  {:kind "GuaranteeRule"
   :name Symbol
   :description (Optional String)
   :when (Optional RuntimeExpr)
   :requires Keyword})

(form (policy name {:keys [when effect]})
  :types {:name (Declares PolicyDecl)
          :when Syntax
          :effect Keyword}
  :ir PolicyRuleIR
  {:kind "PolicyRule"
   :name name
   :when when
   :effect effect})

(form (guarantee name {:keys [description when requires]})
  :types {:name (Declares GuaranteeDecl)
          :description (Optional String)
          :when (Optional Syntax)
          :requires Keyword}
  :ir GuaranteeRuleIR
  {:kind "GuaranteeRule"
   :name name
   :description description
   :when when
   :requires requires})
`;

function isKeyword(expr) {
  return expr?._tag === "Sym" && expr.name.startsWith(":");
}

function parseKeywordArgs(items, startIndex) {
  const args = new Map();
  for (let i = startIndex; i + 1 < items.length; i += 2) {
    const key = items[i];
    if (isKeyword(key)) {
      args.set(key.name.slice(1), items[i + 1]);
    }
  }
  return args;
}

function sliceExpr(expr, source) {
  return source.slice(expr.loc.start, expr.loc.end);
}

/** @type {import("@forma-language/forma/verification").SymbolicPreludeContributor} */
export const rulesPrelude = {
  name: "field-service-rules",
  source: RULES_PRELUDE_SOURCE,
  contribute(exprs, ctx) {
    /** @type {Map<string, string[]>} */
    const policiesByEffect = new Map();

    for (const expr of exprs) {
      if (
        expr._tag !== "List" ||
        expr.items[0]?._tag !== "Sym" ||
        expr.items[0].name !== "policy" ||
        expr.items[1]?._tag !== "Sym"
      ) {
        continue;
      }
      const args = parseKeywordArgs(expr.items, 2);
      const whenExpr = args.get("when");
      const effectExpr = args.get("effect");
      if (!whenExpr || !isKeyword(effectExpr)) continue;

      const list = policiesByEffect.get(effectExpr.name) ?? [];
      list.push(sliceExpr(whenExpr, ctx.source));
      policiesByEffect.set(effectExpr.name, list);
    }

    const obligations = [];
    for (const expr of exprs) {
      if (
        expr._tag !== "List" ||
        expr.items[0]?._tag !== "Sym" ||
        expr.items[0].name !== "guarantee" ||
        expr.items[1]?._tag !== "Sym"
      ) {
        continue;
      }
      const name = expr.items[1].name;
      const args = parseKeywordArgs(expr.items, 2);
      const descriptionExpr = args.get("description");
      const whenExpr = args.get("when");
      const requiresExpr = args.get("requires");
      if (!isKeyword(requiresExpr)) continue;

      const matchingClauses = policiesByEffect.get(requiresExpr.name) ?? [];
      const holds =
        matchingClauses.length === 0
          ? "false"
          : matchingClauses.length === 1
            ? matchingClauses[0]
            : `(or ${matchingClauses.join(" ")})`;

      obligations.push({
        kind: "prove",
        name,
        description:
          descriptionExpr?._tag === "Str" ? descriptionExpr.value : undefined,
        missingSemantics: "mismatch",
        vars: "{:job Job}",
        when: whenExpr ? sliceExpr(whenExpr, ctx.source) : undefined,
        holds,
        span: {
          sourceId: ctx.sourceId,
          startOffset: expr.loc.start,
          endOffset: expr.loc.end,
        },
      });
    }

    return obligations;
  },
};
