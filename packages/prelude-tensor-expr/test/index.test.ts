import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { readFormaManifest } from "@forma-language/core/node";
import { composePreludePackages } from "@forma-language/core/prelude-package";
import {
  TensorExprPreludeLayer,
  TensorExprPreludeService,
  bootstrapTensorExprPreludes,
  formaManifest,
  preludeSource,
  tensorExprPrelude,
} from "../src/index.js";

const packageRoot = resolve(import.meta.dirname, "..");

const sampleProgram = `
(tensor-fn linear
  {:x {:shape [:B 4] :dtype :f32}
   :w {:shape [4 3] :dtype :f32}
   :b {:shape [3] :dtype :f32}}
  (relu (add (matmul x w) b)))
`;

describe("@forma-language/prelude-tensor-expr", () => {
  it("keeps forma.json and embedded preludeSource in sync with src/prelude.lisp", () => {
    const diskManifest = JSON.parse(
      readFileSync(resolve(packageRoot, "forma.json"), "utf8"),
    );
    expect(diskManifest).toEqual(formaManifest);
    expect(readFormaManifest(packageRoot)).toEqual(formaManifest);

    const diskSource = readFileSync(
      resolve(packageRoot, formaManifest.exports["."]),
      "utf8",
    );
    expect(preludeSource).toBe(diskSource);
  });

  it("bootstraps tensor-expr descriptors", () => {
    const bootstrapped = bootstrapTensorExprPreludes();
    expect(bootstrapped.descriptions.get("tensor-fn")).toBeDefined();
  });

  it("injects TensorExprPreludeService via TensorExprPreludeLayer", () => {
    const program = Effect.gen(function* () {
      const service = yield* TensorExprPreludeService;
      const prelude = yield* service.bootstrap();
      const generated = yield* service.generate(sampleProgram, {
        sourceId: "sample.lisp",
      });
      const evaluated = yield* service.evaluate(generated.functions[0]!, {
        x: [[1, -2, 3, 0]],
        w: [
          [1, 0, -1],
          [0, 1, 1],
          [1, -1, 0],
          [2, 1, -1],
        ],
        b: [0.5, -1, 2],
      });
      return {
        hasTensorFn: prelude.descriptions.get("tensor-fn") !== undefined,
        ok: generated.ok,
        hasLinearExport: generated.code?.includes("export const linear =") ?? false,
        evaluated,
      };
    });

    const result = Effect.runSync(
      program.pipe(Effect.provide(TensorExprPreludeLayer)),
    );
    expect(result).toEqual({
      hasTensorFn: true,
      ok: true,
      hasLinearExport: true,
      evaluated: {
        shape: [1, 3],
        dtype: "f32",
        value: [[4.5, 0, 0]],
      },
    });
  });

  it("exports a FormaPreludePackage-compatible tensorExprPrelude descriptor", () => {
    expect(tensorExprPrelude.name).toBe("@forma-language/prelude-tensor-expr");
    expect(tensorExprPrelude.slug).toBe("tensor-expr");
    expect(tensorExprPrelude.version).toBe("0.3.0");
    expect(tensorExprPrelude.formaManifest).toEqual(formaManifest);
    expect(tensorExprPrelude.sources["tensor-expr.lisp"]).toBe(preludeSource);
    expect(tensorExprPrelude.bootstrapOrder).toEqual(["tensor-expr.lisp"]);
    expect(tensorExprPrelude.layer).toBe(TensorExprPreludeLayer);

    const composed = composePreludePackages([tensorExprPrelude]);
    expect(composed.packagesBySlug["tensor-expr"]).toBe(tensorExprPrelude);
    expect(composed.prelude.descriptions.get("tensor-fn")).toBeDefined();
    expect(composed.generatorsBySlug["tensor-expr"]).toBe(tensorExprPrelude.generate);
  });
});
