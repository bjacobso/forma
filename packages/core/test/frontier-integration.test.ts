import { describe, expect, test } from "vitest";
import { Effect } from "effect";
import { inferSource } from "../src/type/index.js";
import * as Root from "../src/index.js";

function infer(source: string) {
  return Effect.runSync(inferSource(source));
}

describe("Linear Types, Information-Flow & Trusted Core Kernel integration", () => {
  test("inferSource natively reports linear/already-consumed on double consumption", () => {
    const result = infer(`
      (type :linear Token (Opaque))
      (: use-token (-> Token Int))
      (define use-token [t] 1)
      (: bad (-> Token Int))
      (define bad [tok]
        (+ (use-token tok) (use-token tok)))
    `);

    const codes = result.diagnostics.map((d) => d.code);
    expect(codes).toContain("linear/already-consumed");
  });

  test("inferSource natively reports linear/unconsumed when a :linear handle is dropped", () => {
    const result = infer(`
      (type :linear Token (Opaque))
      (: leak (-> Token Int))
      (define leak [tok] 42)
    `);

    const codes = result.diagnostics.map((d) => d.code);
    expect(codes).toContain("linear/unconsumed");
  });

  test("inferSource natively checks lattice / Classified programs and reports flow/level-violation", () => {
    const result = infer(`
      (lattice Sensitivity [Public < Internal < PII])

      (type Nurse
        {:name (Classified String Public)
         :ssn  (Classified String PII)})

      (service Logger
        (: info (-> (Classified String Internal) (Effect Unit [] []))))

      (: leak-ssn (-> Nurse (Effect Unit [] [Logger.info])))
      (define leak-ssn [nurse]
        (Logger.info nurse.ssn))
    `);

    const flowDiags = result.diagnostics.filter((d) => d.code === "flow/level-violation");
    expect(flowDiags).toHaveLength(1);
    expect(flowDiags[0]?.source).toBe("flow");
  });

  test("inferSource accepts clean linear and declassified information-flow programs with zero diagnostics", () => {
    const linearOk = infer(`
      (type :linear Token (Tagged (Tok Int)))
      (: use-token (-> Token Int))
      (define use-token [t]
        (match t
          (Tok n) n))
      (: good (-> Token Int))
      (define good [tok] (use-token tok))
    `);
    expect(linearOk.diagnostics).toHaveLength(0);

    const flowOk = infer(`
      (lattice Sensitivity [Public < Internal < PII])

      (type Nurse
        {:name (Classified String Public)
         :ssn  (Classified String PII)})

      (service Compliance
        (: redact (-> (Classified String PII) (Effect (Classified String Internal) [] []))))

      (service Logger
        (: info (-> (Classified String Internal) (Effect Unit [] []))))

      (: log-nurse (-> Nurse (Effect Unit [] [Compliance.redact Logger.info])))
      (define log-nurse [nurse]
        (do! [safe (Compliance.redact nurse.ssn)]
          (Logger.info safe)))
    `);
    expect(flowOk.diagnostics).toHaveLength(0);
  });

  test("root package exports Kernel, linearity, and info-flow APIs", () => {
    expect(typeof Root.Kernel.checkKernelModule).toBe("function");
    expect(typeof Root.Kernel.elaborateToKernelModule).toBe("function");
    expect(typeof Root.Type.checkProgramLinearity).toBe("function");
    expect(typeof Root.Type.checkProgramInfoFlow).toBe("function");
    expect(typeof Root.Type.stripLatticeFormsForRuntime).toBe("function");
  });
});
