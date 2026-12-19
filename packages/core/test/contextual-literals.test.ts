import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { evaluate, typecheck } from "../src/Engine.js";
import { generateEffectProgram, runEffectProgram } from "../src/Mechanics.js";

describe("contextual literal checking", () => {
  it("prints a returned record once when removing indentation makes it fit on one line", () => {
    const source = `(type Receipt (Tagged (Failed {:message String})))
(type Fulfillment {:world String :events (List String) :receipt Receipt})
(: actionError (-> String String Fulfillment))
(define actionError [world message]
  {:world world :events [] :receipt (Receipt.Failed {:message (str "Error: " message)})})`;
    const generated = generateEffectProgram(source);
    expect(generated.diagnostics).toEqual([]);
    expect(generated.code?.match(/events: \[\]/g)).toHaveLength(1);
  });

  it("contextualizes mechanics list literals on either side of a generic call", () => {
    const source = `(type Role (Union "manager" "finance"))
(: roles (List Role)) (define roles ["manager" "finance"])
(: select (-> a a a)) (define select [actual expected] actual)
(: forward (List Role)) (define forward (select roles ["manager" "finance"]))
(: backward (List Role)) (define backward (select ["manager" "finance"] roles))`;
    expect(generateEffectProgram(source).diagnostics).toEqual([]);
  });

  it("keeps mechanics Option schema fields optional and wraps field reads", () => {
    const source = `(type Details {:vendor (Optional String) :asset-tag (Optional String)})
(: valid? (-> Details Bool))
(define valid? [details] (match details.vendor (Some vendor) (= vendor "Acme") None false))
(: request Details) (define request {})
(: valid Bool) (define valid (valid? {:vendor "Acme"}))`;
    const generated = generateEffectProgram(source);
    expect(generated.diagnostics).toEqual([]);
    expect(generated.code).toContain("Option.fromUndefinedOr");
  });

  it.each(["generic-union-literals", "contextual-option-record"])("checks and runs %s", async name => {
    const source = readFileSync(new URL(`../../../conformance/check-run/seeds/${name}.lisp`, import.meta.url), "utf8");
    expect((await typecheck({ source })).diagnostics).toEqual([]);
    expect(await evaluate({ source })).toMatchObject({ diagnostics: [], value: [true, true] });
  });

  it.each([
    '(: d Details) (define d {:vendor "Acme"}) d',
    '(: {:vendor "Acme"} Details)',
    '(: make (-> Bool Details)) (define make [yes] (if yes {:vendor "Acme"} {})) (make true)',
    '(: ds (List Details)) (define ds [{:vendor "Acme"}]) (first ds)',
  ])("normalizes known record literals: %s", async expression => {
    const source = `(type Details {:vendor (Optional String) :asset-tag (Optional String)}) ${expression}`;
    expect((await typecheck({ source })).diagnostics).toEqual([]);
    const result = await evaluate({ source });
    expect(result.diagnostics).toEqual([]);
    expect(result.printed).toContain(':asset-tag');
    expect(result.printed).toContain('Some');
  });

  it("checks keyword list members through a generic parameter", async () => {
    const source = `(type Role (Union :manager :finance))
(: roles (List Role)) (define roles [:manager :finance])
(: same? (-> a a Bool)) (define same? [a b] (= a b))
(same? roles [:manager :finance])`;
    expect((await typecheck({ source })).diagnostics).toEqual([]);
  });

  it.each(['["intruder"]', '(let [role "manager"] [role])'])("rejects a nonmember or widened String: %s", async actual => {
    const source = `(type Role (Union "manager" "finance"))
(: roles (List Role)) (define roles ["manager"])
(: same? (-> a a Bool)) (define same? [a b] (= a b))
(same? roles ${actual})`;
    expect((await typecheck({ source })).diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ severity: "error", code: "typecheck/type-mismatch" }),
    ]));
  });
});

describe("typed tree transformations", () => {
  it("checks record fields against the expected map result", () => {
    const source = `(type Cause (Union "first" "second"))
(type Edit {:path String :cause Cause})
(: edits (-> (List String) (List Edit)))
(define edits [paths] (map (fn [p] {:path p :cause (if (= p "") "first" "second")}) paths))`;
    expect(generateEffectProgram(source).diagnostics).toEqual([]);
    expect(generateEffectProgram(source.replace('"second")}', '"third")}')).diagnostics[0]?.code).toBe("typecheck/type-mismatch");
  });

  it("checks recursive children against their declared record", () => {
    const source = `(type Node {:name String :children (List Node)})
(: visit (-> Node Node))
(define visit [node] {:name node.name :children (map (fn [n] (visit n)) node.children)})`;
    expect(generateEffectProgram(source).diagnostics).toEqual([]);
    expect(generateEffectProgram(source.replace("(visit n)", "(visit node.name)")).ok).toBe(false);
  });
});

it("omits absent fields in record maps nested inside a list fold", async () => {
  const source = `(type Item {:note (Optional String)})
(: copy (-> (List Item) (List Item)))
(define copy [xs] (reduce (fn [all x] (concat all (map (fn [i] {:note i.note}) xs))) [] xs))
(: result (List Item))
(define result (copy [{} {:note "x"}]))`;
  const generated = generateEffectProgram(source);
  expect(generated.diagnostics).toEqual([]);
  expect(generated.code).toContain('option._tag === "Some" ? { note: option.value } : {}');
  const result = await runEffectProgram(source, { entry: "result" });
  expect(result.exit === "success" && result.value).toStrictEqual([{}, { note: "x" }, {}, { note: "x" }]);
});
