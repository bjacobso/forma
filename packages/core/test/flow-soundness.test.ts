import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { Effect } from "effect";
import {
  builtinScheme,
  fnType,
  inferSource,
  mono,
  tBool,
  tInt,
  tStr,
  type BuiltinSchemeProvider,
  type Type,
} from "../src/type/index.js";
import {
  checkModuleGraph,
  linkEffectModules,
  resolveModuleGraph,
  sourceModuleResolver,
} from "../src/Modules.js";
import * as Engine from "../src/Engine.js";
import { generateEffectProgram } from "../src/Mechanics.js";

type Behavior = "accept" | "reject";
type SoundExpect = Behavior | "undecided";
type Classification = "sound" | "known-leak" | "known-over-strict" | "unclear";

interface HostBuiltinSpec {
  readonly name: string;
  readonly params: readonly string[];
  readonly result: string;
}

interface FlowSoundnessCase {
  readonly id: string;
  readonly suite: "baseline" | "adversarial" | "safe-twin";
  readonly pass: "info-flow" | "linearity";
  readonly path: string;
  readonly soundExpect: SoundExpect;
  readonly currentBehavior: Behavior;
  readonly expectedDiagnosticCodes: readonly string[];
  readonly classification: Classification;
  readonly gapCategory: string | null;
  readonly sourceLocation: string | null;
  readonly designQuestion: string | null;
  readonly hostBuiltins?: readonly HostBuiltinSpec[] | undefined;
}

interface CliReachabilityCase {
  readonly path: string;
  readonly feature: "info-flow" | "linearity";
  readonly status: "known-gap" | "fixed";
  readonly currentErrorCode: string;
  readonly expectedMessageSubstring: string;
  readonly expectedDiagnosticCodesWhenFixed: readonly string[];
}

interface ExpectationsManifest {
  readonly version: number;
  readonly checkPath: string;
  readonly cliReachabilityGap: {
    readonly entryPoint: string;
    readonly sourceLocation: string;
    readonly note: string;
    readonly cases: readonly CliReachabilityCase[];
  };
  readonly cases: readonly FlowSoundnessCase[];
}

const SUITE_ROOT = new URL("../../../conformance/flow-soundness/", import.meta.url);
const MANIFEST: ExpectationsManifest = JSON.parse(
  readFileSync(new URL("expectations.json", SUITE_ROOT), "utf8"),
);

function primitiveType(name: string): Type {
  switch (name) {
    case "String":
      return tStr;
    case "Bool":
      return tBool;
    case "Int":
      return tInt;
    default:
      throw new Error(`Unsupported hostBuiltin primitive type in expectations.json: ${name}`);
  }
}

function makeBuiltinScheme(
  specs: readonly HostBuiltinSpec[] | undefined,
): BuiltinSchemeProvider | undefined {
  if (!specs || specs.length === 0) return undefined;
  const map = new Map(
    specs.map((spec) => [
      spec.name,
      mono(fnType(spec.params.map(primitiveType), primitiveType(spec.result))),
    ]),
  );
  return (name) => map.get(name) ?? builtinScheme(name);
}

function makeHostBuiltinDescriptors(
  specs: readonly HostBuiltinSpec[] | undefined,
): readonly Engine.HostBuiltinDescriptor[] | undefined {
  if (!specs || specs.length === 0) return undefined;
  return specs.map((spec) => ({
    name: spec.name,
    typeScheme: {
      kind: "function",
      params: spec.params.map((p) => ({ kind: "type", name: p })),
      result: { kind: "type", name: spec.result },
    },
  }));
}

function readFixture(relPath: string): string {
  return readFileSync(new URL(relPath, SUITE_ROOT), "utf8");
}

function listFixtureFiles(): string[] {
  const dirs = ["baseline", "flow", "linearity"];
  const files: string[] = [];
  for (const dir of dirs) {
    const entries = readdirSync(new URL(`${dir}/`, SUITE_ROOT))
      .filter((name) => name.endsWith(".lisp"))
      .sort();
    for (const name of entries) {
      files.push(`${dir}/${name}`);
    }
  }
  return files;
}

describe("conformance/flow-soundness manifest integrity", () => {
  test("every fixture file is recorded in expectations.json with valid metadata", () => {
    const diskFiles = listFixtureFiles();
    const manifestPaths = MANIFEST.cases.map((c) => c.path).sort();
    expect(manifestPaths).toEqual(diskFiles);

    for (const entry of MANIFEST.cases) {
      const source = readFixture(entry.path);
      const firstLine = source.split("\n")[0] ?? "";
      expect(firstLine.startsWith(";"), `${entry.path} must start with a comment line`).toBe(true);

      switch (entry.classification) {
        case "sound":
          expect(entry.soundExpect === "accept" || entry.soundExpect === "reject").toBe(true);
          expect(entry.currentBehavior).toBe(entry.soundExpect);
          expect(entry.gapCategory).toBeNull();
          expect(entry.sourceLocation).toBeNull();
          break;
        case "known-leak":
          expect(entry.soundExpect).toBe("reject");
          expect(entry.currentBehavior).toBe("accept");
          expect(entry.gapCategory).not.toBeNull();
          expect(entry.sourceLocation).not.toBeNull();
          break;
        case "known-over-strict":
          expect(entry.soundExpect).toBe("accept");
          expect(entry.currentBehavior).toBe("reject");
          expect(entry.gapCategory).not.toBeNull();
          expect(entry.sourceLocation).not.toBeNull();
          expect(entry.expectedDiagnosticCodes.length).toBeGreaterThan(0);
          break;
        case "unclear":
          expect(entry.soundExpect).toBe("undecided");
          expect(entry.gapCategory).not.toBeNull();
          expect(entry.designQuestion).not.toBeNull();
          break;
      }
    }
  });
});

describe("conformance/flow-soundness (library inferSource path)", () => {
  for (const entry of MANIFEST.cases) {
    test(`[${entry.classification}] ${entry.path}`, () => {
      const source = readFixture(entry.path);
      const extraBuiltins = makeBuiltinScheme(entry.hostBuiltins);

      let diagnostics: readonly { code?: string; severity?: string; message: string }[];
      try {
        const result = Effect.runSync(
          inferSource(source, {
            sourceId: entry.path,
            ...(extraBuiltins ? { builtinScheme: extraBuiltins } : {}),
          }),
        );
        diagnostics = result.diagnostics;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        expect.fail(
          `${entry.path} threw unexpectedly during inferSource instead of returning diagnostics: ${msg}`,
        );
        return;
      }

      const errorDiags = diagnostics.filter((d) => d.severity !== "warning");
      const observedBehavior: Behavior = errorDiags.length === 0 ? "accept" : "reject";
      const observedCodes = errorDiags.map((d) => d.code ?? "<no-code>");

      if (entry.classification === "known-leak") {
        if (observedBehavior === "reject") {
          expect.fail(
            `Known leak ${entry.path} (gap: ${entry.gapCategory}) is now REJECTED with [${observedCodes.join(", ")}]. ` +
              `Verify it is rejected for the right flow/linearity reason, then reclassify it as "sound" in ` +
              `conformance/flow-soundness/expectations.json (updating currentBehavior, expectedDiagnosticCodes, ` +
              `gapCategory, and sourceLocation) and update the counts in conformance/flow-soundness/README.md.`,
          );
        }
        expect(observedBehavior).toBe(entry.currentBehavior);
        return;
      }

      if (entry.classification === "known-over-strict") {
        if (observedBehavior === "accept") {
          expect.fail(
            `Known over-strict case ${entry.path} (gap: ${entry.gapCategory}) is now ACCEPTED. ` +
              `Reclassify it as "sound" in conformance/flow-soundness/expectations.json (setting ` +
              `currentBehavior: "accept", expectedDiagnosticCodes: [], gapCategory: null, sourceLocation: null) ` +
              `and update the counts in conformance/flow-soundness/README.md.`,
          );
        }
        expect(observedBehavior).toBe(entry.currentBehavior);
        for (const expectedCode of entry.expectedDiagnosticCodes) {
          expect(
            observedCodes,
            `${entry.path} changed diagnostic codes from [${entry.expectedDiagnosticCodes.join(", ")}] to [${observedCodes.join(", ")}]`,
          ).toContain(expectedCode);
        }
        return;
      }

      if (entry.classification === "unclear") {
        if (observedBehavior !== entry.currentBehavior) {
          expect.fail(
            `Unclear case ${entry.path} changed behavior from ${entry.currentBehavior} to ${observedBehavior} ` +
              `(diagnostics: [${observedCodes.join(", ")}]). Decide its expected semantics and reclassify it ` +
              `in conformance/flow-soundness/expectations.json and conformance/flow-soundness/README.md.`,
          );
        }
        return;
      }

      // classification === "sound": ordinary regression check.
      if (entry.currentBehavior === "accept") {
        expect(
          errorDiags,
          `Sound baseline/case ${entry.path} regressed from accept to reject: ${errorDiags.map((d) => `${d.code}: ${d.message}`).join("; ")}`,
        ).toEqual([]);
      } else {
        expect(
          observedBehavior,
          `Sound case ${entry.path} regressed from reject to accept (expected [${entry.expectedDiagnosticCodes.join(", ")}])`,
        ).toBe("reject");
        for (const expectedCode of entry.expectedDiagnosticCodes) {
          expect(
            observedCodes,
            `Sound case ${entry.path} was rejected, but without expected diagnostic code ${expectedCode}; got [${observedCodes.join(", ")}]`,
          ).toContain(expectedCode);
        }
      }
    });
  }
});

describe("conformance/flow-soundness CLI / module-resolver reachability (RFC 0039 Stage 1)", () => {
  test("cliReachabilityGap manifest entries are all marked fixed", () => {
    for (const entry of MANIFEST.cliReachabilityGap.cases) {
      expect(entry.status).toBe("fixed");
    }
  });

  const baselineCases = MANIFEST.cases.filter((c) => c.suite === "baseline");

  for (const entry of baselineCases) {
    test(`baseline ${entry.path} behaves identically on module path and Engine.typecheck`, () => {
      const source = readFixture(entry.path);
      const graph = resolveModuleGraph({ id: entry.path, source }, sourceModuleResolver([]));
      const modChecked = checkModuleGraph(graph);
      const modErrors = modChecked.diagnostics.filter((d) => d.severity !== "warning");
      const modCodes = modErrors.map((d) => d.code ?? "<no-code>");

      const engineChecked = Engine.typecheck({ sourceId: entry.path, source });
      const engineErrors = engineChecked.diagnostics.filter((d) => d.severity !== "warning");
      const engineCodes = engineErrors.map((d) => d.code ?? "<no-code>");

      if (entry.currentBehavior === "accept") {
        expect(modErrors, `${entry.path} module path errors`).toEqual([]);
        expect(engineErrors, `${entry.path} Engine.typecheck errors`).toEqual([]);
      } else {
        expect(modErrors.length, `${entry.path} should be rejected on module path`).toBeGreaterThan(0);
        expect(engineErrors.length, `${entry.path} should be rejected on Engine.typecheck`).toBeGreaterThan(0);
        for (const expectedCode of entry.expectedDiagnosticCodes) {
          expect(modCodes).toContain(expectedCode);
          expect(engineCodes).toContain(expectedCode);
        }
        // Diagnostics must point at author source with unmangled names.
        for (const diag of [...modErrors, ...engineErrors]) {
          expect(diag.span?.sourceId).toBe(entry.path);
          expect(diag.span?.startLine).toBeGreaterThan(0);
          expect(diag.message).not.toContain("__forma_");
          if (diag.help) expect(diag.help).not.toContain("__forma_");
        }
      }
    });
  }

  test("baseline diagnostics point at exact author source excerpts on module path", () => {
    const checkBaseline = (relPath: string) => {
      const source = readFixture(relPath);
      const graph = resolveModuleGraph({ id: relPath, source }, sourceModuleResolver([]));
      const checked = checkModuleGraph(graph);
      return { source, errors: checked.diagnostics.filter((d) => d.severity !== "warning") };
    };

    const b1 = checkBaseline("baseline/b1-direct-leak.lisp");
    expect(b1.errors).toHaveLength(1);
    expect(b1.errors[0]!.code).toBe("flow/level-violation");
    expect(b1.errors[0]!.message).toContain("Logger.info");
    expect(b1.source.slice(b1.errors[0]!.span!.startOffset, b1.errors[0]!.span!.endOffset)).toBe("nurse.ssn");

    const b3 = checkBaseline("baseline/b3-linear-twice.lisp");
    expect(b3.errors).toHaveLength(1);
    expect(b3.errors[0]!.code).toBe("linear/already-consumed");
    expect(b3.errors[0]!.message).toContain("Token");
    expect(b3.source.slice(b3.errors[0]!.span!.startOffset, b3.errors[0]!.span!.endOffset)).toBe("tok");

    const b5 = checkBaseline("baseline/b5-linear-dropped.lisp");
    expect(b5.errors).toHaveLength(1);
    expect(b5.errors[0]!.code).toBe("linear/unconsumed");
    expect(b5.errors[0]!.message).toContain("Token");
    expect(b5.source.slice(b5.errors[0]!.span!.startOffset, b5.errors[0]!.span!.endOffset)).toBe("tok");

    const b6 = checkBaseline("baseline/b6-implicit-flow.lisp");
    expect(b6.errors).toHaveLength(2);
    expect(b6.errors.every((e) => e.code === "flow/level-violation")).toBe(true);
    expect(b6.source.slice(b6.errors[0]!.span!.startOffset, b6.errors[0]!.span!.endOffset)).toBe('"match"');
    expect(b6.source.slice(b6.errors[1]!.span!.startOffset, b6.errors[1]!.span!.endOffset)).toBe('"no-match"');
  });

  test("module path handles Opaque, :affine, typestate :returns, exports, and colliding level names", () => {
    const linearSource = `
      (type :linear Handle (Opaque))
      (type :affine SoftTok (Tagged (STok Int)))
      (type Draft (Tagged Draft))
      (type Paid (Tagged Paid))
      (type :linear (Order s)
        (Tagged
          (DraftOrder {:id Int} :returns (Order Draft))
          (PaidOrder {:id Int} :returns (Order Paid))))
      (: pay (-> (Order Draft) (Order Paid)))
      (define pay [o] (match o (DraftOrder d) (PaidOrder {:id d.id})))
      (: drop-affine (-> SoftTok Int))
      (define drop-affine [t] 0)
      (export Handle SoftTok Draft Paid Order pay drop-affine)
    `;
    const gLinear = resolveModuleGraph({ id: "linear-features.lisp", source: linearSource }, sourceModuleResolver([]));
    const cLinear = checkModuleGraph(gLinear);
    expect(cLinear.diagnostics.filter((d) => d.severity !== "warning")).toEqual([]);

    const collideSource = `
      (lattice Sensitivity [Public < Secret])
      (type Secret {:val Int})
      (: pub-sink (-> (Classified String Public) String))
      (define pub-sink [s] s)
      (: leak (-> (Classified String Secret) String))
      (define leak [x] (pub-sink x))
      (export Secret pub-sink leak)
    `;
    const gCollide = resolveModuleGraph({ id: "collide.lisp", source: collideSource }, sourceModuleResolver([]));
    const cCollide = checkModuleGraph(gCollide);
    expect(cCollide.diagnostics.map((d) => d.code)).toEqual(["flow/level-violation"]);
  });

  test("host service path accepts :linear Tagged types alongside service declarations", () => {
    const withEffectOp = `
      (type :linear TxHandle (Tagged (Tx Int)))
      (service DB (: query (-> Int (Effect Int [] []))))
      (: begin (-> Int (Effect TxHandle [] [])))
      (define begin [id] (succeed (Tx id)))
      (: use-tx (-> TxHandle (Effect Int [] [DB.query])))
      (define use-tx [tx] (match tx (TxHandle.Tx n) (DB.query n)))
    `;
    const withPureHelper = `
      (type :linear TxHandle (Tagged (Tx Int)))
      (service DB (: query (-> Int (Effect Int [] []))))
      (: f (-> TxHandle Int))
      (define f [tx] (match tx (TxHandle.Tx n) n))
    `;
    expect(Engine.typecheck({ sourceId: "lin-svc-op.lisp", source: withEffectOp }).diagnostics).toEqual([]);
    expect(Engine.typecheck({ sourceId: "lin-svc-fn.lisp", source: withPureHelper }).diagnostics).toEqual([]);

    const generated = generateEffectProgram(withEffectOp, { sourceId: "lin-svc-op.lisp" });
    expect(generated.ok).toBe(true);
    expect(generated.diagnostics).toEqual([]);
    expect(generated.code).toContain("TxHandle");
  });

  test("Effect TypeScript generation checks lattice/Classified programs and erases lattice cleanly", () => {
    const b1 = readFixture("baseline/b1-direct-leak.lisp");
    const genB1 = generateEffectProgram(b1, { sourceId: "baseline/b1-direct-leak.lisp" });
    expect(genB1.ok).toBe(false);
    expect(genB1.diagnostics.map((d) => d.code)).toContain("flow/level-violation");
    expect(genB1.code).toBeUndefined();

    const b2 = readFixture("baseline/b2-declassify-ok.lisp");
    const genB2 = generateEffectProgram(b2, { sourceId: "baseline/b2-declassify-ok.lisp" });
    expect(genB2.ok).toBe(true);
    expect(genB2.diagnostics).toEqual([]);
    expect(genB2.code).toContain("export const Nurse");
    expect(genB2.code).toContain("export const logNurse");
    expect(genB2.code).not.toContain("Classified");
    expect(genB2.code).not.toContain("Sensitivity");

    // Linked module path also erases lattice/Classified cleanly.
    const gB2 = resolveModuleGraph(
      { id: "b2.lisp", source: `${b2}\n(export Nurse Compliance Logger log-nurse)\n` },
      sourceModuleResolver([]),
    );
    const linked = linkEffectModules(gB2);
    expect(linked.ok).toBe(true);
    expect(linked.diagnostics).toEqual([]);
  });
});

describe(`conformance/flow-soundness module-path vs library-path parity (all ${MANIFEST.cases.length} fixtures)`, () => {
  // Every fixture in conformance/flow-soundness/ can be checked as a file module;
  // flow/f08-host-call-journal.lisp supplies its host builtin `send-public` via
  // ModuleCoreOptions.bindings and ModuleCheckOptions.builtinScheme, matching
  // Engine.moduleCoreOptions and the library-path test above.
  for (const entry of MANIFEST.cases) {
    test(`[${entry.classification}] module path matches library path for ${entry.path}`, () => {
      const source = readFixture(entry.path);
      const extraBuiltins = makeBuiltinScheme(entry.hostBuiltins);
      const hostBindings = entry.hostBuiltins?.length
        ? new Set(entry.hostBuiltins.map((b) => b.name))
        : undefined;

      const graph = resolveModuleGraph(
        { id: entry.path, source },
        sourceModuleResolver([]),
        hostBindings ? { bindings: hostBindings } : {},
      );
      const checked = checkModuleGraph(
        graph,
        extraBuiltins ? { builtinScheme: extraBuiltins } : {},
      );
      const errorDiags = checked.diagnostics.filter((d) => d.severity !== "warning");
      const observedBehavior: Behavior = errorDiags.length === 0 ? "accept" : "reject";
      const observedCodes = errorDiags.map((d) => d.code ?? "<no-code>");

      expect(
        observedBehavior,
        `${entry.path} drifted between module path (${observedBehavior}: [${observedCodes.join(", ")}]) and library path (${entry.currentBehavior})`,
      ).toBe(entry.currentBehavior);

      if (entry.currentBehavior === "reject") {
        for (const expectedCode of entry.expectedDiagnosticCodes) {
          expect(
            observedCodes,
            `${entry.path} module path missing expected code ${expectedCode}; got [${observedCodes.join(", ")}]`,
          ).toContain(expectedCode);
        }
      }

      // Also verify Engine.typecheck agrees with the library path (covers the host service route).
      const hostBuiltinsDesc = makeHostBuiltinDescriptors(entry.hostBuiltins);
      const engineResult = Engine.typecheck({
        sourceId: entry.path,
        source,
        ...(hostBuiltinsDesc ? { hostBuiltins: hostBuiltinsDesc } : {}),
      });
      const engineErrors = engineResult.diagnostics.filter((d) => d.severity !== "warning");
      const engineBehavior: Behavior = engineErrors.length === 0 ? "accept" : "reject";
      const engineCodes = engineErrors.map((d) => d.code ?? "<no-code>");
      expect(
        engineBehavior,
        `${entry.path} drifted between Engine.typecheck (${engineBehavior}: [${engineCodes.join(", ")}]) and library path (${entry.currentBehavior})`,
      ).toBe(entry.currentBehavior);
      if (entry.currentBehavior === "reject") {
        for (const expectedCode of entry.expectedDiagnosticCodes) {
          expect(engineCodes).toContain(expectedCode);
        }
      }
    });
  }
});

describe("RFC 0039 Stage 2 audit regressions (fixed-point, fail-closed limits, branch closures, linearity callbacks)", () => {
  const checkCodes = (source: string, sourceId: string): string[] =>
    Effect.runSync(inferSource(source, { sourceId }))
      .diagnostics.filter((d) => d.severity !== "warning")
      .map((d) => d.code ?? "<no-code>");

  test("recursive higher-order closure wrapping fails closed with flow/analysis-limit", () => {
    const source = `
      (lattice Sensitivity [Public < PII])
      (: ssn (Classified String PII))
      (define ssn "000-00-0000")
      (: wrap-only (-> Int (-> String String) String))
      (define wrap-only [n f]
        (if (= n 0)
            (f ssn)
            (wrap-only (- n 1) (fn [x] (f x)))))
      (define run [] (wrap-only 10 (fn [x] x)))
    `;
    expect(checkCodes(source, "audit-wrap-limit.lisp")).toContain("flow/analysis-limit");
  });

  test("recursive global return flowing into a sink inside recursion is caught by fixed-point iteration", () => {
    const source = `
      (lattice Sensitivity [Public < PII])
      (: ssn (Classified String PII))
      (define ssn "000-00-0000")
      (: publish (-> (Classified String Public) String))
      (define publish [s] s)
      (: rec-then-sink (-> Int String))
      (define rec-then-sink [n]
        (if (= n 0)
            (let [v (rec-then-sink 1)]
              (let [_ (publish v)]
                "done"))
            ssn))
      (define run [] (rec-then-sink 0))
    `;
    expect(checkCodes(source, "audit-rec-sink.lisp")).toContain("flow/level-violation");
  });

  test("branch-joined closures preserve all reachable callees and catch leaks", () => {
    const source = `
      (lattice Sensitivity [Public < PII])
      (: ssn (Classified String PII))
      (define ssn "000-00-0000")
      (: publish (-> (Classified String Public) String))
      (define publish [s] s)
      (define bad [flag]
        (let [f (if flag publish (fn [x] x))]
          (f ssn)))
    `;
    expect(checkCodes(source, "audit-branch-closure.lisp")).toContain("flow/level-violation");
  });

  test("reduce fixed-point catches multi-step (>2) accumulator field taint shift", () => {
    const source = `
      (lattice Sensitivity [Public < PII])
      (: ssn (Classified String PII))
      (define ssn "000-00-0000")
      (: publish (-> (Classified String Public) String))
      (define publish [s] s)
      (define step [acc elem] {:a acc.b :b acc.c :c elem})
      (define run []
        (let [out (reduce step {:a "ok" :b "ok" :c "ok"} [ssn])]
          (publish out.a)))
    `;
    expect(checkCodes(source, "audit-reduce-3step.lisp")).toContain("flow/level-violation");
  });

  test("joining a known ADT constructor with an external ADT does not skip sibling match arms", () => {
    const source = `
      (lattice Sensitivity [Public < PII])
      (type Event (Tagged (PublicNote (Classified String Public))
                          (PrivateNote (Classified String PII))))
      (: publish (-> (Classified String Public) String))
      (define publish [s] s)
      (: check-event (-> Bool Event String))
      (define check-event [flag ext]
        (let [e (if flag (PublicNote "ok") ext)]
          (match e
            (PublicNote m) (publish m)
            (PrivateNote s) (publish s))))
    `;
    expect(checkCodes(source, "audit-ctor-join.lisp")).toContain("flow/level-violation");
  });

  test("inline lambda passed to map cannot duplicate a linear resource", () => {
    const source = `
      (type :linear Token (Tagged (Tok Int)))
      (: bad (-> Token (List (List Token))))
      (define bad [t] (map (fn [x] [x x]) [t]))
    `;
    expect(checkCodes(source, "audit-map-inline-dup.lisp")).toContain("linear/already-consumed");
  });

  test("layer service method cannot drop a linear parameter", () => {
    const source = `
      (type :linear Token (Tagged (Tok Int)))
      (service Gate (: accept (-> Token (Effect Int [] []))))
      (layer BadGate :provides Gate
        (define accept [t] (succeed 0)))
    `;
    expect(checkCodes(source, "audit-layer-linear-drop.lisp")).toContain("linear/unconsumed");
  });
});
