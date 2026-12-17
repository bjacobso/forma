import { describe, expect, test } from "vitest";
import { Effect } from "effect";
import { Type } from "../src/index.js";
import { bootstrapFromSources } from "../src/descriptor/bootstrap.js";
import { elaborateProgram } from "../src/descriptor/elaborate.js";
import { generateEffectProgram } from "../src/mechanics/elaborate.js";
import { protocolType } from "../src/surface/contract.js";
import { Reader } from "../src/index.js";

const elaborate = (prelude: string, source: string) => {
  const result = elaborateProgram(source, { prelude: bootstrapFromSources("", prelude) });
  return {
    ok: result.ok,
    payloads: result.declarations.map(declaration => declaration.payload),
    diagnostics: result.diagnostics.map(diagnostic => ({
      message: diagnostic.message,
      text: diagnostic.span ? source.slice(diagnostic.span.startOffset, diagnostic.span.endOffset) : undefined,
    })),
  };
};
const infer = (source: string) => Effect.runPromise(Type.inferSourceStr(source));

describe("refined fields in form contracts", () => {
  test("patterned IR fields accept matching values and reject others at the form", () => {
    const prelude = `(type SlugIR {:kind "Slug" :slug (String :pattern "^[a-z]+$")})
      (form (slug value) :types {:value String} :ir SlugIR {:kind "Slug" :slug value})`;
    const result = elaborate(prelude, '(slug "abc") (slug "ABC")');
    expect(result.payloads).toEqual([{ kind: "Slug", slug: "abc" }]);
    expect(result.diagnostics).toEqual([{ message: "payload.slug must match the pattern ^[a-z]+$", text: '(slug "ABC")' }]);
  });

  test("refined aliases check the values they name", () => {
    const prelude = `(type ResourceKey (String :pattern "^[a-z]+(?:[.-][a-z]+)*$" :title "resource key"))
      (type NodeName (String :pattern "^[a-z_]+$"))
      (type NodeIR (Union {:type "wait" :name NodeName} {:type "send" :name NodeName}))
      (type FlowIR {:kind "Flow" :key ResourceKey :nodes (List NodeIR)})
      (form (flow key node ...) :types {:key String :node (List String)} :ir FlowIR
        {:kind "Flow" :key key :nodes (map (fn [n] {:type "wait" :name n}) node)})`;
    expect(elaborate(prelude, '(flow "acme.reminder" "wait_two_days")').payloads).toEqual([
      { kind: "Flow", key: "acme.reminder", nodes: [{ type: "wait", name: "wait_two_days" }] },
    ]);
    expect(elaborate(prelude, '(flow "Acme reminder" "Wait")').diagnostics.map(d => d.message)).toEqual([
      "payload.key must match the pattern ^[a-z]+(?:[.-][a-z]+)*$; payload.nodes[0] does not match any Union member",
    ]);
  });

  test("length and range refinements check IR values", () => {
    const prelude = `(type FieldIR {:kind "Field" :label (String :min-length 1 :max-length 5) :width (Int :min 1 :max 12) :tags (List String :max-length 1)})
      (form (field label width tag ...) :types {:label String :width Int :tag (List String)} :ir FieldIR
        {:kind "Field" :label label :width width :tags tag})`;
    expect(elaborate(prelude, '(field "Name" 6 "a")').diagnostics).toEqual([]);
    expect(elaborate(prelude, '(field "" 0 "a" "b") (field "Too long" 13)').diagnostics.map(d => d.message)).toEqual([
      "payload.label must have at least 1 character; payload.width must be at least 1; payload.tags must have at most 1 item",
      "payload.label must have at most 5 characters; payload.width must be at most 12",
    ]);
  });

  test("refined and enum holes check literals where the author wrote them", () => {
    const prelude = `(type Status (Union "active" "inactive"))
      (type AccountIR {:kind "Account" :name String :status Status})
      (form (account name status) :types {:name (String :pattern "^[a-z]+$") :status Status} :ir AccountIR
        {:kind "Account" :name name :status status})`;
    expect(elaborate(prelude, '(account "ada" "active")').ok).toBe(true);
    expect(elaborate(prelude, '(account "Ada" "actve")').diagnostics).toEqual([
      { message: "name must match the pattern ^[a-z]+$", text: '"Ada"' },
      { message: 'status must be one of "active", "inactive"', text: '"actve"' },
    ]);
  });

  test("Type holes accept refinements and reject them on types they do not apply to", () => {
    const prelude = `(type Digits (Brand String))
      (type IntakeIR {:kind "Intake" :fields Json})
      (form (intake fields) :types {:fields (Record Type)} :ir IntakeIR {:kind "Intake" :fields fields})`;
    expect(elaborate(prelude, '(intake {:allowances (Int :min 0 :max 99) :tags (List String :max-length 3) :zip (Digits :pattern "^[0-9]+$")})')).toEqual({
      ok: true,
      diagnostics: [],
      payloads: [{ kind: "Intake", fields: [
        [":allowances", ["Int", ":min", 0, ":max", 99]],
        [":tags", ["List", "String", ":max-length", 3]],
        [":zip", ["Digits", ":pattern", "^[0-9]+$"]],
      ] }],
    });
    expect(elaborate(prelude, '(intake {:a (String :min 1) :b (Digits :max 9) :c (Int :finite true) :d (Bool :min-length 1)})').diagnostics).toEqual([
      { message: ":min applies to Int and Float.", text: ":min" },
      { message: ":max applies to Int and Float.", text: ":max" },
      { message: ":finite applies to Float.", text: ":finite" },
      { message: ":min-length applies to String and List.", text: ":min-length" },
    ]);
  });

  test("type-definition keeps refinements only when asked", () => {
    const prelude = `(type ShapeIR {:kind "Shape" :plain Json :refined Json})
      (form (shape name) :types {:name Symbol} :ir ShapeIR
        {:kind "Shape" :plain (type-definition name) :refined (type-definition name :refinements)})`;
    expect(elaborate(prelude, '(type Allowances (Int :min 0 :doc "Count")) (shape Allowances)').payloads).toEqual([
      { kind: "Shape", plain: "Int", refined: ["Int", ":min", 0] },
    ]);
    expect(elaborate(prelude, '(type Profile {:tags (List String :max-length 3 :doc "Tags") :name String}) (shape Profile)').payloads).toEqual([
      { kind: "Shape", plain: { tags: ["List", "String"], name: "String" }, refined: { tags: ["List", "String", ":max-length", 3], name: "String" } },
    ]);
  });

  test("refinement metadata does not hide the base protocol type", () => {
    expect(protocolType(Effect.runSync(Reader.parseToSExpr('(String :pattern "^a")')))).toEqual({ type: "string" });
  });
});

describe("child forms", () => {
  const prelude = `(type ClauseIR {:kind "Clause" :weight Int})
    (type RuleIR {:kind "Rule" :clauses (List ClauseIR)})
    (form (clause weight) :types {:weight Int} :ir ClauseIR {:kind "Clause" :weight weight})
    (form (rule clause ...) :types {:clause (List clause)} :ir RuleIR {:kind "Rule" :clauses clause})`;

  test("report errors at the child, not the parent", () => {
    const result = elaborate(prelude, '(rule (clause 1)\n  (clause "heavy")\n  (clause 2.5))');
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toEqual([
      { message: 'weight does not match its declared hole type: expected Int, got String "heavy"', text: '"heavy"' },
      { message: "weight does not match its declared hole type: expected Int, got Float 2.5", text: "2.5" },
    ]);
  });

  test("still project valid children", () => {
    expect(elaborate(prelude, "(rule (clause 1) (clause 2))").payloads).toEqual([
      { kind: "Rule", clauses: [{ kind: "Clause", weight: 1 }, { kind: "Clause", weight: 2 }] },
    ]);
  });
});

describe("scoped expressions", () => {
  const prelude = `(type Status (Union "active" "inactive"))
    (type CondIR {:kind "Cond"})
    (form (visible-when condition) :types {:condition (Expr Bool)} :ir CondIR
      :scope {:condition (fn [holes] {:present? (quote (-> (Option a) Bool))
                                      :nickname (quote (Option String))
                                      :age (quote (Option Int))
                                      :status (quote Status)
                                      :plan (quote (Union "free" "paid"))})}
      {:kind "Cond"})`;

  test("generic scope functions apply to differently typed bindings", () => {
    expect(elaborate(prelude, "(visible-when (and (present? nickname) (present? age)))").diagnostics).toEqual([]);
  });

  test("enum bindings compare with their members and reject other literals", () => {
    expect(elaborate(prelude, '(visible-when (or (= status "active") (= plan "paid")))').diagnostics).toEqual([]);
    expect(elaborate(prelude, '(visible-when (= status "actve"))').diagnostics).toEqual([
      { message: expect.stringContaining('Expected Union<"active", "inactive">, found "actve"'), text: '"actve"' },
    ]);
    expect(elaborate(prelude, '(visible-when (and (present? age) (= nickame "x")))').diagnostics).toEqual([
      { message: expect.stringContaining("nickame"), text: "nickame" },
    ]);
  });
});

describe("enum equality", () => {
  const color = '(type Color (Union "red" "green"))';
  test.each([
    `${color} (: f (-> Color Bool)) (define f [c] (= c "red")) (f "red")`,
    `${color} (: f (-> Color Bool)) (define f [c] (= "green" c)) (f "red")`,
    `${color} (: f (-> Color String Bool)) (define f [c s] (= c s)) (f "red" "x")`,
    '(type Size (Union 1 2)) (: f (-> Size Bool)) (define f [s] (!= s 2)) (f 1)',
  ])("accepts %s", async source => {
    expect(await infer(source)).toBe("Bool");
  });

  test("vector literals check their items against an enum list", async () => {
    const oneOf = '(: one-of? (-> a (List a) Bool)) (define one-of? [x xs] true)';
    expect(await infer(`${color} ${oneOf} (: f (-> Color Bool)) (define f [c] (one-of? c ["red" "green"])) (f "red")`)).toBe("Bool");
    await expect(infer(`${color} ${oneOf} (: f (-> Color Bool)) (define f [c] (one-of? c ["red" "blu"])) (f "red")`)).rejects.toThrow('Expected Union<"red", "green">, found "blu"');
  });

  test.each([
    [`${color} (: f (-> Color Bool)) (define f [c] (= c "blue")) (f "red")`, 'Expected Union<"red", "green">, found "blue"'],
    ['(type Color (Union :red :green)) (: f (-> Color Bool)) (define f [c] (= c :blu)) (f :red)', "Expected Union<:red, :green>, found :blu"],
  ])("rejects %s", async (source, message) => {
    await expect(infer(source)).rejects.toThrow(message);
  });
});

describe("refinements in generated Effect schemas", () => {
  test("emit Effect filters", () => {
    const result = generateEffectProgram('(type Field {:name (String :pattern "^[a-z]+$" :min-length 1 :max-length 20) :width (Int :min 1 :max 12) :tags (List String :max-length 3) :wait (Float :finite true :min 0)})');
    expect(result.diagnostics).toEqual([]);
    const code = result.code ?? "";
    expect(code).toContain('name: Schema.String.check(Schema.isPattern(new RegExp("^[a-z]+$", "u"))).check(Schema.isMinLength(1)).check(Schema.isMaxLength(20)),');
    expect(code).toContain("width: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).check(Schema.isLessThanOrEqualTo(12)),");
    expect(code).toContain("tags: Schema.Array(Schema.String).check(Schema.isMaxLength(3)),");
    expect(code).toContain("wait: Schema.Number.check(Schema.isFinite()).check(Schema.isGreaterThanOrEqualTo(0)),");
  });

  test("Null is JSON null", () => {
    const result = generateEffectProgram('(type Run {:deleted_at (Optional (Union String Null))}) (: deleted (-> Run (Option (Union String Null)))) (define deleted [run] (get run :deleted_at))');
    expect(result.diagnostics).toEqual([]);
    expect(result.code).toContain("deleted_at: Schema.optionalKey(Schema.Union([Schema.String, Schema.Null])),");
    expect(result.code).toContain("Option.Option<string | null>");
  });

  test("reject filters on types they do not apply to", () => {
    const result = generateEffectProgram('(type Bad {:a (Int :pattern "x") :b (Bool :min-length 1) :c (String :min 1) :d (String :min-length -1)})');
    expect(result.diagnostics.map(d => d.message)).toEqual([":min-length metadata expects a non-negative Int"]);
    expect(generateEffectProgram('(type Bad {:a (Int :pattern "x") :b (Bool :min-length 1) :c (String :min 1) :d (Int :finite true)})').diagnostics.map(d => d.message)).toEqual([
      ":pattern applies to String.",
      ":min-length applies to String and List.",
      ":min applies to Int and Float.",
      ":finite applies to Float.",
    ]);
  });
});
