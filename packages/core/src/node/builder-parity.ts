import { deepStrictEqual, equal, ok } from "node:assert/strict";
import type { BootstrappedPrelude } from "../descriptor/bootstrap.js";
import { elaborateSources } from "../descriptor/elaborate.js";

export interface BuilderParityCase {
  readonly source: string;
  readonly formName: string;
  /** Required when setup declarations or other forms appear in the source. */
  readonly declarationIndex?: number;
  /** Invoke the compiled SDK. No source strings are executed as JavaScript. */
  readonly build: () => unknown;
}

/** Assert exact payload parity, including missing properties, before JSON serialization. */
export function assertBuilderParity(prelude: BootstrappedPrelude, example: BuilderParityCase): void {
  const { formName, source, declarationIndex, build } = example;
  const result = elaborateSources([{ sourceId: "builder-parity.lisp", source }], { prelude });
  ok(result.ok, result.diagnostics.map(d => d.message).join("\n"));
  if (declarationIndex === undefined) {
    equal(result.declarations.length, 1, "Choose declarationIndex for a multi-declaration example");
  }
  const declaration = result.declarations[declarationIndex ?? 0];
  ok(declaration, "No declaration at the selected index");
  equal(declaration.formName, formName);
  deepStrictEqual(build(), declaration.payload);
}
