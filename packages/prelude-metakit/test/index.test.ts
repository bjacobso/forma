import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import type { FormaPreludePackage } from "@forma-language/core/prelude-package";
import {
  MetaKitPreludeLayer,
  MetaKitPreludeService,
  bootstrapMetaKitPreludes,
  formaManifest,
  metakitPrelude,
  preludeSource,
  type MetaKitCompileResult,
} from "../src/index.js";

const packageRoot = resolve(import.meta.dirname, "..");

const sampleMetaKitSource = `
(type AccountStatus (Union "open" "frozen"))

(type Account
  {:status AccountStatus
   :balance Int
   :reserved Int})

(invariant Account
  (and (>= state.balance 0)
       (>= state.reserved 0)
       (<= state.reserved state.balance)))

(transition Withdraw
  {:state Account
   :input {:amount Int}
   :when (and (= state.status "open")
              (> input.amount 0)
              (<= input.amount (- state.balance state.reserved)))
   :apply [(set :balance (- state.balance input.amount))]})

(machine AccountMachine
  {:state Account
   :transitions [Withdraw]})
`;

describe("@forma-language/prelude-metakit", () => {
  it("keeps forma.json and embedded preludeSource in sync with src/prelude.lisp", () => {
    const diskManifest = JSON.parse(
      readFileSync(resolve(packageRoot, "forma.json"), "utf8"),
    );
    expect(diskManifest).toEqual(formaManifest);

    const diskSource = readFileSync(
      resolve(packageRoot, formaManifest.exports["."]),
      "utf8",
    );
    expect(preludeSource).toBe(diskSource);
  });

  it("bootstraps metakit descriptors", () => {
    const bootstrapped = bootstrapMetaKitPreludes();
    expect(bootstrapped.descriptions.get("invariant")).toBeDefined();
    expect(bootstrapped.descriptions.get("transition")).toBeDefined();
    expect(bootstrapped.descriptions.get("machine")).toBeDefined();
  });

  it("injects MetaKitPreludeService via MetaKitPreludeLayer", () => {
    const program = Effect.gen(function* () {
      const service = yield* MetaKitPreludeService;
      const prelude = yield* service.bootstrap();
      const compiled = yield* service.compileProgram(sampleMetaKitSource);
      const emitted = yield* service.emitTypeScript(compiled.program!);
      const canFrozen = yield* service.evaluateTransitionCan(
        compiled.program!,
        "Withdraw",
        { state: { status: "frozen" } },
      );
      const checked = yield* service.checkMachineInvariants(compiled.program!, {
        "Account.balance": [0, 5, 10],
        "Account.reserved": [0, 5],
        "Withdraw.amount": [0, 5, 10],
      });
      return {
        hasInvariant: prelude.descriptions.get("invariant") !== undefined,
        compiledOk: compiled.ok,
        hasTransitionMake: emitted.includes("Transition.make"),
        canFrozenVerdict: canFrozen.verdict,
        checkedVerdict: checked.verdict,
      };
    });

    const result = Effect.runSync(
      program.pipe(Effect.provide(MetaKitPreludeLayer)),
    );
    expect(result).toEqual({
      hasInvariant: true,
      compiledOk: true,
      hasTransitionMake: true,
      canFrozenVerdict: "False",
      checkedVerdict: "holds-in-model",
    });
  });

  it("exports a FormaPreludePackage metakitPrelude descriptor", () => {
    const pkg: FormaPreludePackage<MetaKitPreludeService, MetaKitCompileResult> =
      metakitPrelude;
    expect(pkg.name).toBe("@forma-language/prelude-metakit");
    expect(pkg.slug).toBe("metakit");
    expect(pkg.version).toBe("0.3.0");
    expect(pkg.formaManifest).toEqual(formaManifest);
    expect(pkg.sources["metakit.lisp"]).toBe(preludeSource);
    expect(pkg.bootstrapOrder).toEqual(["metakit.lisp"]);
    expect(pkg.layer).toBe(MetaKitPreludeLayer);
    expect(metakitPrelude.service).toBe(MetaKitPreludeService);

    const generated = metakitPrelude.generate(sampleMetaKitSource);
    expect(generated.ok).toBe(true);
    expect(generated.code).toContain("Machine.make");
  });
});
