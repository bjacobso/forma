/**
 * Miniature deployment access-gates prelude demonstrating that the same
 * `SymbolicPreludeContributor` hook supports an unrelated domain with
 * `:missing-semantics :three-valued`, different entities, and different unions.
 */

const ACCESS_GATES_PRELUDE_SOURCE = `
(type Environment (Union "dev" "staging" "prod"))
(type Role (Union "viewer" "deployer" "admin"))
(type Identity
  {:role Role
   :mfa_verified (Optional (Nullable Bool))})
(type DeploymentRequest
  {:env Environment
   :identity Identity})

(type GateRuleIR
  {:kind "GateRule"
   :name Symbol
   :when RuntimeExpr
   :decision Keyword})

(type GateCheckIR
  {:kind "GateCheck"
   :name Symbol
   :description (Optional String)
   :vars (Optional RuntimeExpr)
   :when (Optional RuntimeExpr)
   :must (Optional Keyword)
   :holds (Optional RuntimeExpr)})

(form (gate name {:keys [when decision]})
  :types {:name (Declares GateDecl)
          :when Syntax
          :decision Keyword}
  :ir GateRuleIR
  {:kind "GateRule"
   :name name
   :when when
   :decision decision})

(form (check-gate name {:keys [description vars when must holds]})
  :types {:name (Declares GateCheckDecl)
          :description (Optional String)
          :vars (Optional Syntax)
          :when (Optional Syntax)
          :must (Optional Keyword)
          :holds (Optional Syntax)}
  :ir GateCheckIR
  {:kind "GateCheck"
   :name name
   :description description
   :vars vars
   :when when
   :must must
   :holds holds})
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
export const accessGatesPrelude = {
  name: "deployment-access-gates",
  source: ACCESS_GATES_PRELUDE_SOURCE,
  contribute(exprs, ctx) {
    /** @type {Map<string, string[]>} */
    const gatesByDecision = new Map();

    for (const expr of exprs) {
      if (
        expr._tag !== "List" ||
        expr.items[0]?._tag !== "Sym" ||
        expr.items[0].name !== "gate" ||
        expr.items[1]?._tag !== "Sym"
      ) {
        continue;
      }
      const args = parseKeywordArgs(expr.items, 2);
      const whenExpr = args.get("when");
      const decisionExpr = args.get("decision");
      if (!whenExpr || !isKeyword(decisionExpr)) continue;

      const list = gatesByDecision.get(decisionExpr.name) ?? [];
      list.push(sliceExpr(whenExpr, ctx.source));
      gatesByDecision.set(decisionExpr.name, list);
    }

    const obligations = [];
    for (const expr of exprs) {
      if (
        expr._tag !== "List" ||
        expr.items[0]?._tag !== "Sym" ||
        expr.items[0].name !== "check-gate" ||
        expr.items[1]?._tag !== "Sym"
      ) {
        continue;
      }
      const name = expr.items[1].name;
      const args = parseKeywordArgs(expr.items, 2);
      const descriptionExpr = args.get("description");
      const varsExpr = args.get("vars");
      const whenExpr = args.get("when");
      const mustExpr = args.get("must");
      const holdsExpr = args.get("holds");

      let holds;
      if (holdsExpr) {
        holds = sliceExpr(holdsExpr, ctx.source);
      } else if (isKeyword(mustExpr)) {
        const clauses = gatesByDecision.get(mustExpr.name) ?? [];
        holds =
          clauses.length === 0
            ? "false"
            : clauses.length === 1
              ? clauses[0]
              : `(or ${clauses.join(" ")})`;
      } else {
        continue;
      }

      obligations.push({
        kind: "prove",
        name,
        description:
          descriptionExpr?._tag === "Str" ? descriptionExpr.value : undefined,
        missingSemantics: "three-valued",
        vars: varsExpr ? sliceExpr(varsExpr, ctx.source) : "{:req DeploymentRequest}",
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
