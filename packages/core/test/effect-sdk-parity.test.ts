import { Effect } from "effect";
import { expect, test } from "vitest";
import { bootstrapFromSources } from "../src/Descriptor.js";
import { verifyEffectSdk } from "../src/Node.js";

const prelude = bootstrapFromSources("", `
  (type FlagIR {:active (Optional Bool)})
  (form (flag {:keys [active]})
    :examples [[(flag)] [(flag :active false)]]
    :types {:active (Optional Bool)} :ir FlagIR {:active active})
  (type PredicateIR {:enabled Bool})
  (form (predicate enabled) :types {:enabled (Expr Bool)}
    :examples [[(predicate true)]]
    :ir PredicateIR {:enabled enabled})`);

const identity = (x: unknown) => x;
const good = {
  make: identity, makeEffect: (x: unknown) => Effect.succeed(x),
  decodeSync: identity, decode: (x: unknown) => Effect.succeed(x),
};
const sdk = { Flag: good, Predicate: good };

test.each(["make", "makeEffect", "decode", "decodeSync"] as const)("isolates broken %s before serialization", async stage => {
  const broken = () => {
    const value = { active: undefined };
    return stage === "makeEffect" || stage === "decode" ? Effect.succeed(value) : value;
  };
  const report = await verifyEffectSdk({prelude, forms: ["flag"], sdk: {Flag: {...good, [stage]: broken}}});
  expect(report).toMatchObject({ok: false, failed: 2, passed: 0, direct: [], uncovered: ["flag"]});
  for (const c of report.cases) expect(c.diagnostic).toMatchObject({stage, path: ["flag"]});
});

test("keeps invalid source, missing expression adapters and unsupported targets distinct", async () => {
  const report = await verifyEffectSdk({prelude, forms: ["flag", "predicate"], sdk, examples: [
    {sourceId: "setup.lisp", source: "(flag) (predicate true)"},
    {sourceId: "invalid.lisp", source: "(flag :invalid true)"},
    {sourceId: "empty.lisp", source: "; no declaration"},
    {sourceId: "valid.lisp", source: "(flag :active false)"},
  ]});
  expect(report).toMatchObject({
    ok: false, direct: ["flag"], passed: 1, failed: 1, unsupported: 2,
    missingAdapters: ["predicate.enabled"], uncovered: ["predicate"],
  });
  expect(report.cases[0]?.diagnostic).toMatchObject({stage: "input", path: ["predicate","enabled"]});
  expect(report.cases[1]?.diagnostic?.sourceDiagnostics?.[0]).toMatchObject({
    code: expect.any(String), span: {sourceId: "invalid.lisp"},
  });
  expect(report.cases.map(c => c.status)).toEqual(["unsupported", "failed", "unsupported", "passed"]);
});

test("a missing namespace or no examples cannot pass vacuously", async () => {
  expect(await verifyEffectSdk({prelude, forms: ["flag"], sdk: {}})).toMatchObject({ok: false, unsupported: 2});
  expect(await verifyEffectSdk({prelude, forms: ["flag"], sdk, examples: []})).toMatchObject({ok: false, uncovered: ["flag"]});
});

test("treats lists inside Syntax records as data without invoking a same-named builder", async () => {
  const prelude = bootstrapFromSources("", `
    (type KindIR {:value String})
    (form (kind fields) :types {:fields Syntax} :ir KindIR {:value "literal"})`);
  function make({fields}: {fields: {type: string[]}}) {
    expect(fields.type).toStrictEqual(["kind", "fast", "slow"]);
    return {value: "literal"};
  }
  const report = await verifyEffectSdk({
    prelude, forms: ["kind"], examples: [{sourceId: "data.lisp", source: '(kind {:type (kind "fast" "slow")})'}],
    sdk: {Kind: {...good, make, makeEffect: (input: Parameters<typeof make>[0]) => Effect.succeed(make(input))}},
  });
  expect(report).toMatchObject({ok: true, direct: ["kind"], nestedOnly: []});
});
