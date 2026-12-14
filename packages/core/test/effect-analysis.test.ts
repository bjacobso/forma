import { expect, test } from "vitest";
import { analyzeEffects, allowEffects } from "../src/EffectSystem.js";
import { checkEffectProgram } from "../src/Type.js";

const source = `
(error Declined)
(service Stripe (: charge (-> Int (Effect String [Declined] []))))
(: charge (-> Int (Effect String [Declined] [Stripe.charge])))
(define charge [n] (Stripe.charge n))
`;

test("independent signature analyses compose without changing HM acceptance", () => {
  const checked = checkEffectProgram(source, { sourceId: "pay.lisp" });
  const findings = analyzeEffects(checked, ["charge"], [
    allowEffects({ requirements: ["Stripe"], errors: ["Declined"] }),
    allowEffects({ requirements: [], errors: [] }),
    {
      name: "no-payment-access",
      analyze: s => ({ status: s.requirements.includes("Stripe.charge") ? "violation" : "pass" }),
    },
  ]);
  expect(findings.map(f => f.status)).toEqual(["pass", "violation", "violation"]);
  expect(findings[1]?.reason).toContain("Declined");
  expect(findings[2]).toMatchObject({ analysis: "no-payment-access", binding: "charge", span: { sourceId: "pay.lisp" } });
  expect(checked.ok).toBe(true);
});

test("unknown bindings and failed checking cannot authorize a policy", () => {
  const policy = allowEffects({ requirements: [] });
  expect(analyzeEffects(checkEffectProgram(source), ["absent"], [policy])[0]?.status).toBe("unknown");
  expect(policy.analyze({ name: "f", display: "", requirements: ["$r"], errors: [] }).status).toBe("unknown");
  expect(() => analyzeEffects(checkEffectProgram("("), ["charge"], [policy])).toThrow(/successfully checked/);
});
