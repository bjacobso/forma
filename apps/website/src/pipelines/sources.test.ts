import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { evaluate, expand, parse, typecheck } from "@forma-language/core/engine";
import { getPipeline } from ".";
import { schemaDeclarations } from "./canonicalIr";
import {
  contractSource,
  contractType,
  defineEntityDescriptor,
  entitySchemaSource,
  gadtExistentialListSource,
  gadtInvalidTransitionSource,
  gadtStateMachineSource,
  metakitAccountSource,
  metakitBrokenGuardSource,
  undeclaredCapabilitySource,
  undeclaredFailureSource,
} from "./sources";

const repoFile = (path: string) =>
  readFileSync(resolve(import.meta.dirname, "../../../..", path), "utf8");

describe("entities pipeline", () => {
  test("uses the canonical IR conformance fixture source verbatim", () => {
    expect(entitySchemaSource).toBe(repoFile("conformance/fixtures/canonical-ir/schema.lisp"));
  });

  test("shows a verbatim descriptor from the ontology prelude", () => {
    expect(repoFile("preludes/ontology.lisp")).toContain(defineEntityDescriptor);
  });

  test("targets the declarations emitted for schema.lisp", () => {
    expect(schemaDeclarations().map(({ kind, name }) => `${kind} ${String(name)}`)).toEqual([
      "Entity Department",
      "Entity Employee",
      "Query employee-directory",
    ]);
    expect(getPipeline("entities").preview?.output).toContain('"from": "Employee"');
  });

  test("reads and expands without rewriting descriptor forms", () => {
    const parsed = parse({ sourceId: "entities", source: entitySchemaSource });
    const expanded = expand({ sourceId: "entities", source: entitySchemaSource });

    expect(parsed.diagnostics).toEqual([]);
    expect(expanded.diagnostics).toEqual([]);
    expect(expanded.ast).toEqual(parsed.ast);
  });
});

describe("contracts pipeline", () => {
  const check = (source: string) =>
    typecheck({ sourceId: "contracts", source, result: "per-expression" });

  test("infers the success value, failures, and requirements", () => {
    const result = check(contractSource);

    expect(result.diagnostics).toEqual([]);
    expect(result.display).toBe(contractType);
  });

  test.each([
    ["capability", undeclaredCapabilitySource],
    ["failure", undeclaredFailureSource],
  ])("rejects an undeclared %s at the call that introduces it", (_, source) => {
    const [diagnostic, ...rest] = check(source).diagnostics;
    const operationStart = source.indexOf("(Console.print");

    expect(rest).toEqual([]);
    expect(diagnostic).toMatchObject({ severity: "error", phase: "typecheck" });
    expect(diagnostic?.span?.startOffset).toBe(operationStart);
  });

  test("offers every contract source as a variant", () => {
    expect(getPipeline("contracts").variants?.map((variant) => variant.source)).toEqual([
      contractSource,
      undeclaredCapabilitySource,
      undeclaredFailureSource,
    ]);
  });
});

describe("gadt-state-machine pipeline", () => {
  test("is a live pipeline with valid, invalid-transition, and existential variants", () => {
    const pipeline = getPipeline("gadt-state-machine");

    expect(pipeline.badge).toBe("live");
    expect(pipeline.passes).toEqual(["parse", "expand", "typecheck", "evaluate"]);
    expect(pipeline.variants?.map((variant) => variant.id)).toEqual([
      "valid-pipeline",
      "invalid-transition",
      "existential-list",
    ]);
    expect(pipeline.variants?.map((variant) => variant.source)).toEqual([
      gadtStateMachineSource,
      gadtInvalidTransitionSource,
      gadtExistentialListSource,
    ]);
  });

  test.each([
    ["valid-pipeline", gadtStateMachineSource],
    ["invalid-transition", gadtInvalidTransitionSource],
    ["existential-list", gadtExistentialListSource],
  ])("reads the %s variant cleanly", (id, source) => {
    const parsed = parse({ sourceId: `gadt-${id}`, source });

    expect(parsed.diagnostics).toEqual([]);
  });

  test("valid-pipeline typechecks and evaluates to the shipped order", async () => {
    const checked = typecheck({
      sourceId: "gadt-valid-pipeline",
      source: gadtStateMachineSource,
    });
    expect(checked.diagnostics).toEqual([]);

    const evaluated = await evaluate({
      sourceId: "gadt-valid-pipeline",
      source: gadtStateMachineSource,
    });
    expect(evaluated.diagnostics).toEqual([]);
    expect(evaluated.printed).toBe('{:id 1 :receipt "rcpt_42" :tracking "1Z999" :_tag "ShippedOrder"}');
  });

  test("invalid-transition is rejected at compile time with a type mismatch", () => {
    const checked = typecheck({
      sourceId: "gadt-invalid-transition",
      source: gadtInvalidTransitionSource,
    });
    expect(checked.diagnostics.length).toBeGreaterThan(0);
    expect(checked.diagnostics[0]).toMatchObject({
      severity: "error",
      phase: "typecheck",
      code: "typecheck/type-mismatch",
    });
  });

  test("existential-list typechecks and evaluates heterogeneous packed orders", async () => {
    const checked = typecheck({
      sourceId: "gadt-existential-list",
      source: gadtExistentialListSource,
    });
    expect(checked.diagnostics).toEqual([]);

    const evaluated = await evaluate({
      sourceId: "gadt-existential-list",
      source: gadtExistentialListSource,
    });
    expect(evaluated.diagnostics).toEqual([]);
    expect(evaluated.printed).toBe("[1 2]");
  });
});

describe("metakit pipeline", () => {
  test("is a live domain pipeline with safe-guard and broken-guard variants", () => {
    const pipeline = getPipeline("metakit");

    expect(pipeline.group).toBe("domain");
    expect(pipeline.badge).toBe("live");
    expect(pipeline.dialect).toBe("metakit");
    expect(pipeline.preludes).toBe("metakit");
    expect(pipeline.target?.language).toBe("typescript");
    expect(pipeline.variants?.map((variant) => variant.id)).toEqual([
      "safe-guard",
      "broken-guard",
    ]);
    expect(pipeline.variants?.map((variant) => variant.source)).toEqual([
      metakitAccountSource,
      metakitBrokenGuardSource,
    ]);
  });

  test.each([
    ["safe-guard", metakitAccountSource],
    ["broken-guard", metakitBrokenGuardSource],
  ])("reads the %s variant cleanly", (id, source) => {
    const parsed = parse({ sourceId: `metakit-${id}`, source });
    expect(parsed.diagnostics).toEqual([]);
  });
});
