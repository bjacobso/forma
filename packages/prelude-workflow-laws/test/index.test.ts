import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  WorkflowLawsPreludeLayer,
  WorkflowLawsPreludeService,
  bootstrapWorkflowLawsPreludes,
  exploreWorkflowModel,
  formaManifest,
  parseWorkflowModelFromSource,
  preludeSource,
  verifyWorkflowSource,
  workflowLawsPrelude,
} from "../src/index.js";

const packageRoot = resolve(import.meta.dirname, "..");

const safeWorkflowSource = `
(workflow-model ReleaseGate
  :assumptions ["Finite single-item release gate."]
  (initial {:authorized false :released false})
  (transition authorize
    :guard (not state.authorized)
    :update (assoc state :authorized true))
  (transition release
    :guard state.authorized
    :update (assoc state :released true))
  (law release-requires-auth
    :description "Every release must be authorized."
    :when state.released
    :holds state.authorized))
`;

const unsafeWorkflowSource = `
(workflow-model BrokenReleaseGate
  (initial {:authorized false :released false})
  (transition release-without-auth
    :guard (not state.released)
    :update (assoc state :released true))
  (law release-requires-auth
    :when state.released
    :holds state.authorized))
`;

describe("@forma-language/prelude-workflow-laws", () => {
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

  it("bootstraps workflow-laws descriptors", () => {
    const bootstrapped = bootstrapWorkflowLawsPreludes();
    expect(bootstrapped.descriptions.get("workflow-model")).toBeDefined();
    expect(bootstrapped.descriptions.get("domain")).toBeDefined();
    expect(bootstrapped.descriptions.get("initial")).toBeDefined();
    expect(bootstrapped.descriptions.get("transition")).toBeDefined();
    expect(bootstrapped.descriptions.get("law")).toBeDefined();
  });

  it("verifies safe models and produces shortest counterexamples for violated laws", () => {
    const parsed = parseWorkflowModelFromSource(safeWorkflowSource);
    expect(parsed.ok).toBe(true);
    expect(parsed.model).toBeDefined();

    const safeReport = exploreWorkflowModel(parsed.model!);
    expect(safeReport.verdict).toBe("holds-in-model");
    expect(safeReport.fixedPointReached).toBe(true);
    expect(safeReport.vacuousLaws).toEqual([]);
    expect(safeReport.unreachableTransitions).toEqual([]);

    const unsafeReport = verifyWorkflowSource(unsafeWorkflowSource);
    expect(unsafeReport.verdict).toBe("counterexample");
    expect(unsafeReport.counterexample?.violatedLaw).toBe("release-requires-auth");
    expect(unsafeReport.counterexample?.steps.length).toBe(1);
    expect(unsafeReport.counterexample?.steps[0]?.transition).toBe(
      "release-without-auth",
    );
  });

  it("injects WorkflowLawsPreludeService via WorkflowLawsPreludeLayer", () => {
    const program = Effect.gen(function* () {
      const service = yield* WorkflowLawsPreludeService;
      const prelude = yield* service.bootstrap();
      const parsed = yield* service.parseWorkflowModel(safeWorkflowSource, {
        prelude,
      });
      const explored = yield* service.exploreWorkflowModel(parsed.model!);
      const violated = yield* service.verifyWorkflowSource(unsafeWorkflowSource, {
        prelude,
      });
      return {
        hasWorkflowModel:
          prelude.descriptions.get("workflow-model") !== undefined,
        safeVerdict: explored.verdict,
        unsafeVerdict: violated.verdict,
      };
    });

    const result = Effect.runSync(
      program.pipe(Effect.provide(WorkflowLawsPreludeLayer)),
    );
    expect(result).toEqual({
      hasWorkflowModel: true,
      safeVerdict: "holds-in-model",
      unsafeVerdict: "counterexample",
    });
  });

  it("exports a FormaPreludePackage-shaped workflowLawsPrelude descriptor", () => {
    expect(workflowLawsPrelude.name).toBe("@forma-language/prelude-workflow-laws");
    expect(workflowLawsPrelude.slug).toBe("workflow-laws");
    expect(workflowLawsPrelude.version).toBe("0.3.0");
    expect(workflowLawsPrelude.formaManifest).toEqual(formaManifest);
    expect(workflowLawsPrelude.sources["workflow-laws.lisp"]).toBe(
      preludeSource,
    );
    expect(workflowLawsPrelude.bootstrapOrder).toEqual(["workflow-laws.lisp"]);
    expect(workflowLawsPrelude.layer).toBe(WorkflowLawsPreludeLayer);
  });
});
