import { expect, test } from "vitest";
import { bootstrapFromSources } from "../src/descriptor/bootstrap.js";
import { assertBuilderParity, generateBuilderParityCases } from "../src/Node.js";

const prelude = bootstrapFromSources([{ sourceId: "examples.lisp", source: `
(type Mode (Union "fast" "slow"))
(type JobIR {:mode Mode :active (Optional Bool) :note (Optional String) :limits Json})
(form (job mode {:keys [is-active note limits]})
  :examples [[(job "fast" :is-active false :limits {:steps [1 2]})]]
  :types {:mode Mode :is-active (Optional Bool) :note (Optional String) :limits Json}
  :ir JobIR
  {:mode mode :active is-active :note note :limits limits})
(type TagIR {:value String})
(form (tag value)
  :examples [[(tag "one")] [(tag "two")]]
  :types {:value String} :ir TagIR {:value value})
(form (badge style)
  :examples [[(tag "setup") (badge "plain")]]
  :types {:style (Union "plain" "multi-line")} :ir TagIR {:value style})
(form (fragment value)
  :examples [[(fragment word)]]
  :types {:value Syntax} :ir TagIR {:value (str value)})
` }]);

test("mutates one slot at a time and preserves literal records, false and omission", () => {
  const builder = {
    make(mode: string, options: { isActive?: boolean; note?: string; limits: unknown }) {
      return { mode, limits: options.limits,
        ...(options.isActive === undefined ? {} : { active: options.isActive }),
        ...(options.note === undefined ? {} : { note: options.note }) };
    },
  };
  const cases = generateBuilderParityCases(prelude, { formName: "job", builder, optionKeyStyle: "camelCase" });
  expect(cases.map(c => c.variation)).toEqual([
    "original", 'mode: "slow"', "is-active: absent", "is-active: true", 'note: ""',
  ]);
  for (const c of cases) assertBuilderParity(prelude, c);
});

test("preserves setup and selects the corresponding variant method", () => {
  const builder = { plain: () => ({ value: "plain" }), multiLine: () => ({ value: "multi-line" }) };
  const cases = generateBuilderParityCases(prelude, { formName: "badge", builder });
  expect(cases.map(c => c.declarationIndex)).toEqual([1, 1]);
  for (const c of cases) assertBuilderParity(prelude, c);
});

test("includes each original, deduplicates samples per example and exposes mismatches", () => {
  const cases = generateBuilderParityCases(prelude, {
    formName: "tag", samples: { value: ['"one"', '"one"'] },
    builder: { make: (value: string) => ({ value: value === "one" ? "wrong" : value }) },
  });
  expect(cases.map(c => c.exampleIndex)).toEqual([0, 1, 1]);
  expect(() => assertBuilderParity(prelude, cases[0]!)).toThrow(/wrong/);
  assertBuilderParity(prelude, cases[1]!);
});

test("fails explicitly on ambiguous input, missing methods, and malformed samples", () => {
  const builder = { make: () => ({}) };
  expect(() => generateBuilderParityCases(prelude, { formName: "fragment", builder })).toThrow(/explicit/);
  expect(() => generateBuilderParityCases(prelude, { formName: "badge", builder })).toThrow(/plain/);
  expect(() => generateBuilderParityCases(prelude, {
    formName: "tag", builder, samples: { value: ["1 2"] },
  })).toThrow(/one literal/);
  expect(() => generateBuilderParityCases(prelude, {
    formName: "tag", builder, samples: { unknown: [] },
  })).toThrow(/Unknown sample/);
});
