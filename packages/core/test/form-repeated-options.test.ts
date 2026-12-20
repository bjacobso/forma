import { describe, expect, test } from "vitest";
import { bootstrapFromSources } from "../src/descriptor/bootstrap.js";
import { elaborateProgram } from "../src/descriptor/elaborate.js";
import { emitFormLisp } from "../src/descriptor/form-printer.js";
import { checkModuleGraph, resolveModuleGraph, sourceModuleResolver } from "../src/Modules.js";
import { formPatternSlots, formShape } from "../src/surface/form.js";

const RULE_PRELUDE = `
(type RuleIR {:kind "Rule" :head Syntax :when (Optional (List Syntax)) :effective (Optional Syntax)})

(form (rule head {:keys [when ... effective]})
  "Derives statements when all clauses hold."
  :types {:head Syntax
          :when (Optional (List Syntax))
          :effective (Optional Syntax)}
  :ir RuleIR
  :examples [[(rule (needs ?p food-cert)
                :when (placement ?p :role "kitchen" :state "CA")
                      (active ?p)
                :effective ["2026-01-01" _])]]
  {:kind "Rule" :head head :when when :effective effective})

(type DutyIR
  {:kind "Duty"
   :name Symbol
   :modality Keyword
   :on Syntax
   :to Syntax
   :when (Optional (List Syntax))
   :by (Optional Syntax)
   :else (Optional Syntax)})

(form (duty name modality {:keys [on to when ... by else]})
  "Declares a duty with multi-clause :when section."
  :types {:name (Declares Duty)
          :modality (Union :must :may :should)
          :on Syntax
          :to Syntax
          :when (Optional (List Syntax))
          :by (Optional Syntax)
          :else (Optional Syntax)}
  :ir DutyIR
  {:kind "Duty" :name name :modality modality :on on :to to :when when :by by :else else})
`;

describe("repeated keyword options ({:keys [section ...]})", () => {
  test("parses pattern slots and canonical shape with repeated options", () => {
    const prelude = bootstrapFromSources("", RULE_PRELUDE);
    const rule = prelude.descriptions.get("rule")!;
    expect(formPatternSlots(rule.surface!).map(({ hole, kind, repeated, optional }) => ({ hole, kind, repeated, optional }))).toEqual([
      { hole: "head", kind: "positional", repeated: false, optional: false },
      { hole: "when", kind: "option", repeated: true, optional: true },
      { hole: "effective", kind: "option", repeated: false, optional: true },
    ]);
    expect(formShape("rule", rule.surface!)).toBe("(rule head [:when when...] [:effective effective])");
  });

  test("elaborates omitted, single-clause, and multi-clause keyword sections alongside logic variables", () => {
    const prelude = bootstrapFromSources("", RULE_PRELUDE);
    const program = `
(rule (trusted registry food-cert))

(rule (needs ?p food-cert)
  :when (placement ?p :role "kitchen" :state "CA")
  :effective ["2026-01-01" _])

(rule (met ?p food-cert)
  :when (said ?who (certified ?p.worker food :until ?exp))
        (trusted ?who food-cert)
        (> ?exp (today)))

(duty supply :must :on ?p.worker :to employer
  :when (needs ?p ?x) (not (met ?p ?x))
  :by (- ?p.start (days 2))
  :else (hold-start ?p))
`;
    const result = elaborateProgram(program, { prelude });
    expect(result.diagnostics).toEqual([]);
    expect(result.declarations).toHaveLength(4);
    expect(result.declarations[0]!.payload).toEqual({
      kind: "Rule",
      head: ["trusted", "registry", "food-cert"],
    });
    expect(result.declarations[1]!.payload).toEqual({
      kind: "Rule",
      head: ["needs", "?p", "food-cert"],
      when: [["placement", "?p", ":role", "kitchen", ":state", "CA"]],
      effective: ["2026-01-01", "_"],
    });
    expect(result.declarations[2]!.payload).toEqual({
      kind: "Rule",
      head: ["met", "?p", "food-cert"],
      when: [
        ["said", "?who", ["certified", "?p.worker", "food", ":until", "?exp"]],
        ["trusted", "?who", "food-cert"],
        [">", "?exp", ["today"]],
      ],
    });
    expect(result.declarations[2]!.syntax.holes["when"]).toHaveLength(3);
    expect(result.declarations[3]!.payload).toEqual({
      kind: "Duty",
      name: "supply",
      modality: "must",
      on: "?p.worker",
      to: "employer",
      when: [["needs", "?p", "?x"], ["not", ["met", "?p", "?x"]]],
      by: ["-", "?p.start", ["days", 2]],
      else: ["hold-start", "?p"],
    });
  });

  test("rejects repeated keyword options with zero items or non-List types", () => {
    const prelude = bootstrapFromSources("", RULE_PRELUDE);
    const emptyAtEnd = elaborateProgram("(rule (needs ?p food-cert) :when)", { prelude });
    expect(emptyAtEnd.diagnostics.some(d => d.code === "elaborate/malformed-form" && /needs a value/.test(d.message))).toBe(true);

    const emptyBeforeOption = elaborateProgram('(rule (needs ?p food-cert) :when :effective ["2026-01-01" _])', { prelude });
    expect(emptyBeforeOption.diagnostics.some(d => d.code === "elaborate/malformed-form" && /needs a value/.test(d.message))).toBe(true);

    expect(() =>
      bootstrapFromSources(
        "",
        `(type BadIR {:kind "Bad" :when Syntax})
         (form (bad {:keys [when ...]}) :types {:when Syntax} :ir BadIR {:kind "Bad" :when when})`,
      ),
    ).toThrow(/repeated option :when must have a \(List \.\.\.\) type/);
  });

  test("resolves check :at paths into repeated keyword sections", () => {
    const prelude = bootstrapFromSources(
      "",
      `(type RuleIR {:kind "Rule" :head Syntax :when (Optional (List Syntax))})
       (form (rule head {:keys [when ...]})
         :types {:head Syntax :when (Optional (List Syntax))}
         :check (fn [{:keys [when]}]
                  (if (nil? when)
                    []
                    [{:severity :error :code "rule/bad-clause" :message "second clause" :at [:when 1]}]))
         :ir RuleIR
         {:kind "Rule" :head head :when when})`,
    );
    const source = "(rule (f ?x) :when (a ?x) (b ?x))";
    const result = elaborateProgram(source, { prelude });
    expect(result.diagnostics).toHaveLength(1);
    const span = result.diagnostics[0]!.span!;
    expect(source.slice(span.startOffset, span.endOffset)).toBe("(b ?x)");
  });

  test("round-trips repeated keyword options through emitFormLisp", () => {
    const prelude = bootstrapFromSources("", RULE_PRELUDE);
    const ruleDesc = prelude.descriptions.get("rule")!;
    const printed = emitFormLisp(
      ruleDesc,
      {
        kind: "Rule",
        head: ["met", "?p", "food-cert"],
        when: [["a", "?p"], ["b", "?p"]],
        effective: ["2026-01-01", "_"],
      },
      prelude.descriptions.list(),
    );
    expect(printed).toContain(":when");
    expect(printed).toContain('["a" "?p"]');
    expect(printed).toContain('["b" "?p"]');
    expect(printed).toContain(":effective");
    const reparsed = elaborateProgram(printed, { prelude });
    expect(reparsed.diagnostics).toEqual([]);
    expect(reparsed.declarations[0]!.payload).toEqual({
      kind: "Rule",
      head: ["met", "?p", "food-cert"],
      when: [["a", "?p"], ["b", "?p"]],
      effective: ["2026-01-01", "_"],
    });
  });

  test("works cleanly through file module graphs without triggering typed holes on ?var syntax", () => {
    const lib = {
      id: "attest.lisp",
      source: `(export rule duty)\n${RULE_PRELUDE}`,
    };
    const app = {
      id: "policy.lisp",
      source: `
(import "./attest.lisp" [rule duty])
(rule (met ?p food-cert)
  :when (said ?who (certified ?p.worker food :until ?exp))
        (trusted ?who food-cert)
        (> ?exp (today)))
(duty supply :must :on ?p.worker :to employer
  :when (needs ?p ?x) (not (met ?p ?x))
  :by (- ?p.start (days 2))
  :else (hold-start ?p))
`,
    };
    const graph = resolveModuleGraph(app, sourceModuleResolver([lib, app]));
    const checked = checkModuleGraph(graph);
    expect(checked.diagnostics).toEqual([]);
  });

  test("validates nested single child forms cleanly in linked file modules", () => {
    const lib = {
      id: "scenario.lisp",
      source: `
(export scenario at expect-at say)
(type SayIR {:kind "Say" :party Symbol :statement Syntax :evidence (Optional Symbol)})
(type AtIR {:kind "At" :timestamp String :event SayIR})
(type ExpectAtIR {:kind "ExpectAt" :timestamp String :assertion Syntax})
(type scenario-step (Union AtIR ExpectAtIR))
(type ScenarioIR {:kind "Scenario" :name String :steps (List scenario-step)})

(form (say party statement {:keys [evidence]})
  :types {:party Symbol :statement Syntax :evidence (Optional Symbol)}
  :ir SayIR
  {:kind "Say" :party party :statement statement :evidence evidence})

(form (at timestamp event)
  :types {:timestamp String :event say}
  :ir AtIR
  {:kind "At" :timestamp timestamp :event event})

(form (expect-at timestamp assertion)
  :types {:timestamp String :assertion Syntax}
  :ir ExpectAtIR
  {:kind "ExpectAt" :timestamp timestamp :assertion assertion})

(form (scenario name step ...)
  :types {:name (Declares Scenario String) :step (List scenario-step)}
  :ir ScenarioIR
  {:kind "Scenario" :name name :steps step})
`,
    };
    const app = {
      id: "test.lisp",
      source: `
(import "./scenario.lisp" [scenario at expect-at say])
(scenario "expiry"
  (at "2026-03-01" (say employer (placement p1 :worker w1)))
  (expect-at "2026-03-02" (owes w1 supply)))
`,
    };
    const graph = resolveModuleGraph(app, sourceModuleResolver([lib, app]));
    const checked = checkModuleGraph(graph);
    expect(checked.diagnostics).toEqual([]);
  });
});
