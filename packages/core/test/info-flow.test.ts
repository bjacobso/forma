import { describe, expect, test } from "vitest";
import { Effect } from "effect";
import { parseManyToSExpr } from "../src/reader/index.js";
import {
  checkProgramInfoFlow,
  parseLatticeDecl,
  stripLatticeFormsForRuntime,
} from "../src/type/info-flow.js";
import { formatSExprMany } from "../src/Formatter.js";
import { inferSource } from "../src/type/index.js";

function parse(source: string) {
  return Effect.runSync(parseManyToSExpr(source));
}

function check(source: string) {
  return checkProgramInfoFlow(parse(source));
}

const healthcarePrelude = `
(lattice Sensitivity [Public < Internal < PII < Secret])

(type Nurse
  {:name (Classified String Internal)
   :ssn (Classified String PII)})

(service Logger
  (: info (-> (Classified String Internal) (Effect Unit [] []))))

(service Compliance
  (: redact (-> (Classified String PII) (Effect (Classified String Internal) [] []))))
`;

describe("Lattice information-flow / PII taint checker (info-flow.ts)", () => {
  test("1. valid Sensitivity lattice + Nurse record + Compliance.redact -> Logger.info passes cleanly", () => {
    const source = `
      ${healthcarePrelude}

      (: log-nurse (-> Nurse (Effect Unit [] [Compliance.redact Logger.info])))
      (define log-nurse [nurse]
        (do! [safe-ssn (Compliance.redact nurse.ssn)
              _ (Logger.info nurse.name)
              _ (Logger.info safe-ssn)]
          Unit))
    `;

    const result = check(source);
    expect(result.ok).toBe(true);
    expect(result.diagnostics).toEqual([]);

    const lat = result.lattices.get("Sensitivity");
    expect(lat).toBeDefined();
    expect(lat!.flowsTo("Public", "Internal")).toBe(true);
    expect(lat!.flowsTo("Public", "Secret")).toBe(true);
    expect(lat!.flowsTo("PII", "Internal")).toBe(false);
    expect(lat!.join("Public", "PII")).toBe("PII");
    expect(lat!.join("Internal", "Secret")).toBe("Secret");
  });

  test("1b. also supports (record Name {...}) declaration syntax", () => {
    const source = `
      (lattice Sensitivity [Public < Internal < PII < Secret])
      (record Patient {:label (Classified String Public) :ssn (Classified String PII)})
      (service Logger (: info (-> (Classified String Internal) (Effect Unit [] []))))
      (: log-label (-> Patient (Effect Unit [] [Logger.info])))
      (define log-label [p] (Logger.info p.label))
    `;

    const result = check(source);
    expect(result.ok).toBe(true);
    expect(result.diagnostics).toEqual([]);
  });

  test("2. direct leak (Logger.info nurse.ssn) rejected with flow/level-violation (PII -> Internal)", () => {
    const source = `
      ${healthcarePrelude}

      (: bad-log (-> Nurse (Effect Unit [] [Logger.info])))
      (define bad-log [nurse]
        (Logger.info nurse.ssn))
    `;

    const result = check(source);
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toHaveLength(1);

    const diag = result.diagnostics[0]!;
    expect(diag.code).toBe("flow/level-violation");
    expect(diag.actualLevel).toBe("PII");
    expect(diag.expectedLevel).toBe("Internal");
    expect(diag.sinkName).toBe("Logger.info");
    expect(diag.message).toContain("PII");
    expect(diag.message).toContain("Internal");
    expect(diag.message.toLowerCase()).toContain("declassification");
    // Source span points directly at `nurse.ssn`
    expect(source.slice(diag.span.start, diag.span.end)).toBe("nurse.ssn");
  });

  test("3. transitive promotion (Public -> Internal -> PII allowed; Secret -> PII rejected)", () => {
    const valid = check(`
      (lattice Sensitivity [Public < Internal < PII < Secret])
      (service Audit
        (: accept-internal (-> (Classified String Internal) (Effect Unit [] [])))
        (: accept-pii (-> (Classified String PII) (Effect Unit [] []))))

      (: pub (Classified String Public))
      (: intl (Classified String Internal))

      (: promote (-> (Classified String Public) (Classified String Internal) (Effect Unit [] [Audit])))
      (define promote [p i]
        (do! [_ (Audit.accept-internal p)
              _ (Audit.accept-pii p)
              _ (Audit.accept-pii i)]
          Unit))
    `);
    expect(valid.ok).toBe(true);
    expect(valid.diagnostics).toEqual([]);

    const invalid = check(`
      (lattice Sensitivity [Public < Internal < PII < Secret])
      (service Audit
        (: accept-pii (-> (Classified String PII) (Effect Unit [] []))))

      (: leak-secret (-> (Classified String Secret) (Effect Unit [] [Audit.accept-pii])))
      (define leak-secret [top-secret]
        (Audit.accept-pii top-secret))
    `);
    expect(invalid.ok).toBe(false);
    expect(invalid.diagnostics).toHaveLength(1);
    expect(invalid.diagnostics[0]!.code).toBe("flow/level-violation");
    expect(invalid.diagnostics[0]!.actualLevel).toBe("Secret");
    expect(invalid.diagnostics[0]!.expectedLevel).toBe("PII");
  });

  test("3b. partial-order diamond lattice computes reachability, LUB join, and rejects incomparable flows", () => {
    const source = `
      (lattice Domain [Public < Internal Internal < PII Internal < Financial PII < Secret Financial < Secret])
      (service Billing (: charge (-> (Classified String Financial) (Effect Unit [] []))))
      (service Vault (: store (-> (Classified String Secret) (Effect Unit [] []))))

      (: ok-store (-> Bool (Classified String PII) (Classified String Financial) (Effect Unit [] [Vault.store])))
      (define ok-store [flag ssn card]
        (Vault.store (if flag ssn card)))

      (: bad-cross (-> (Classified String PII) (Effect Unit [] [Billing.charge])))
      (define bad-cross [ssn]
        (Billing.charge ssn))
    `;

    const result = check(source);
    const lat = result.lattices.get("Domain")!;
    expect(lat).toBeDefined();
    expect(lat.flowsTo("Public", "Secret")).toBe(true);
    expect(lat.flowsTo("PII", "Financial")).toBe(false);
    expect(lat.flowsTo("Financial", "PII")).toBe(false);
    expect(lat.join("PII", "Financial")).toBe("Secret");

    expect(result.ok).toBe(false);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]!.code).toBe("flow/level-violation");
    expect(result.diagnostics[0]!.actualLevel).toBe("PII");
    expect(result.diagnostics[0]!.expectedLevel).toBe("Financial");
  });

  test("4. join across if/match branches (Public + PII joins to PII, rejected at Internal sink)", () => {
    const ifLeak = check(`
      ${healthcarePrelude}

      (: branch-leak (-> Bool (Classified String Public) Nurse (Effect Unit [] [Logger.info])))
      (define branch-leak [flag pub nurse]
        (Logger.info (if flag pub nurse.ssn)))
    `);
    expect(ifLeak.ok).toBe(false);
    expect(ifLeak.diagnostics).toHaveLength(1);
    expect(ifLeak.diagnostics[0]!.code).toBe("flow/level-violation");
    expect(ifLeak.diagnostics[0]!.actualLevel).toBe("PII");
    expect(ifLeak.diagnostics[0]!.expectedLevel).toBe("Internal");

    const matchLeak = check(`
      ${healthcarePrelude}
      (type (Option a) (Tagged (Some a) None))

      (: match-branch-leak (-> (Option Int) (Classified String Public) Nurse (Effect Unit [] [Logger.info])))
      (define match-branch-leak [opt pub nurse]
        (Logger.info
          (match opt
            (Some _) nurse.ssn
            None pub)))
    `);
    expect(matchLeak.ok).toBe(false);
    expect(matchLeak.diagnostics).toHaveLength(1);
    expect(matchLeak.diagnostics[0]!.code).toBe("flow/level-violation");
    expect(matchLeak.diagnostics[0]!.actualLevel).toBe("PII");
    expect(matchLeak.diagnostics[0]!.expectedLevel).toBe("Internal");

    // Public + Internal joins to Internal -> allowed at Internal sink
    const ifOk = check(`
      ${healthcarePrelude}

      (: branch-ok (-> Bool (Classified String Public) Nurse (Effect Unit [] [Logger.info])))
      (define branch-ok [flag pub nurse]
        (Logger.info (if flag pub nurse.name)))
    `);
    expect(ifOk.ok).toBe(true);
    expect(ifOk.diagnostics).toEqual([]);
  });

  test("5. implicit flow: branching on PII taints branch result and sinks inside branch", () => {
    // Value-level implicit flow: (if (= nurse.ssn "000") "yes" "no") is tainted as PII
    const valueImplicit = check(`
      ${healthcarePrelude}

      (: implicit-value-leak (-> Nurse (Effect Unit [] [Logger.info])))
      (define implicit-value-leak [nurse]
        (Logger.info (if (= nurse.ssn "000") "yes" "no")))
    `);
    expect(valueImplicit.ok).toBe(false);
    expect(valueImplicit.diagnostics).toHaveLength(1);
    expect(valueImplicit.diagnostics[0]!.code).toBe("flow/level-violation");
    expect(valueImplicit.diagnostics[0]!.actualLevel).toBe("PII");
    expect(valueImplicit.diagnostics[0]!.expectedLevel).toBe("Internal");
    expect(valueImplicit.diagnostics[0]!.implicitFlow).toBe(true);

    // Control-flow implicit flow: sink executed inside a PII-guarded branch
    const controlImplicit = check(`
      ${healthcarePrelude}

      (: implicit-control-leak (-> Nurse (Effect Unit [] [Logger.info])))
      (define implicit-control-leak [nurse]
        (if (= nurse.ssn "000")
          (Logger.info "match")
          (Logger.info "no-match")))
    `);
    expect(controlImplicit.ok).toBe(false);
    expect(controlImplicit.diagnostics.length).toBeGreaterThanOrEqual(1);
    expect(controlImplicit.diagnostics[0]!.code).toBe("flow/level-violation");
    expect(controlImplicit.diagnostics[0]!.actualLevel).toBe("PII");
    expect(controlImplicit.diagnostics[0]!.expectedLevel).toBe("Internal");
    expect(controlImplicit.diagnostics[0]!.implicitFlow).toBe(true);

    // Match-scrutinee implicit flow
    const matchImplicit = check(`
      ${healthcarePrelude}

      (: implicit-match-leak (-> Nurse (Effect Unit [] [Logger.info])))
      (define implicit-match-leak [nurse]
        (Logger.info
          (match nurse.ssn
            "000" "yes"
            _ "no")))
    `);
    expect(matchImplicit.ok).toBe(false);
    expect(matchImplicit.diagnostics).toHaveLength(1);
    expect(matchImplicit.diagnostics[0]!.code).toBe("flow/level-violation");
    expect(matchImplicit.diagnostics[0]!.actualLevel).toBe("PII");
    expect(matchImplicit.diagnostics[0]!.expectedLevel).toBe("Internal");
  });

  test("6. cyclic lattice declarations are rejected with flow/cyclic-lattice", () => {
    const linearCycle = check(`(lattice Bad [A < B < A])`);
    expect(linearCycle.ok).toBe(false);
    expect(linearCycle.diagnostics).toHaveLength(1);
    expect(linearCycle.diagnostics[0]!.code).toBe("flow/cyclic-lattice");
    expect(linearCycle.diagnostics[0]!.latticeName).toBe("Bad");
    expect(linearCycle.diagnostics[0]!.cycle).toBeDefined();

    const selfLoop = check(`(lattice Self [Public < Public])`);
    expect(selfLoop.ok).toBe(false);
    expect(selfLoop.diagnostics[0]!.code).toBe("flow/cyclic-lattice");

    const multiEdgeCycle = check(`
      (lattice PartialCycle
        [Public < Internal]
        [Internal < PII]
        [PII < Public])
    `);
    expect(multiEdgeCycle.ok).toBe(false);
    expect(multiEdgeCycle.diagnostics[0]!.code).toBe("flow/cyclic-lattice");
    expect(multiEdgeCycle.diagnostics[0]!.latticeName).toBe("PartialCycle");
  });

  test("7. forged declassification in user define is rejected; destructuring & helpers propagate taint", () => {
    // Forged declassification without calling a declared declassification service
    const forged = check(`
      ${healthcarePrelude}

      (: fake-redact (-> (Classified String PII) (Effect (Classified String Internal) [] [])))
      (define fake-redact [s]
        (succeed s))
    `);
    expect(forged.ok).toBe(false);
    expect(forged.diagnostics).toHaveLength(1);
    expect(forged.diagnostics[0]!.code).toBe("flow/level-violation");
    expect(forged.diagnostics[0]!.actualLevel).toBe("PII");
    expect(forged.diagnostics[0]!.expectedLevel).toBe("Internal");

    // Destructuring + get + keyword accessors preserve field classification
    const destructured = check(`
      ${healthcarePrelude}

      (: leak-via-let (-> Nurse (Effect Unit [] [Logger.info])))
      (define leak-via-let [nurse]
        (let [{:ssn raw} nurse]
          (Logger.info raw)))

      (: leak-via-get (-> Nurse (Effect Unit [] [Logger.info])))
      (define leak-via-get [nurse]
        (Logger.info (get nurse :ssn)))

      (: leak-via-kw (-> Nurse (Effect Unit [] [Logger.info])))
      (define leak-via-kw [nurse]
        (Logger.info (:ssn nurse)))
    `);
    expect(destructured.ok).toBe(false);
    expect(destructured.diagnostics).toHaveLength(3);
    for (const d of destructured.diagnostics) {
      expect(d.code).toBe("flow/level-violation");
      expect(d.actualLevel).toBe("PII");
      expect(d.expectedLevel).toBe("Internal");
    }

    // Unannotated helper propagates taint into sink
    const viaHelper = check(`
      ${healthcarePrelude}

      (define send-log [msg] (Logger.info msg))

      (: call-helper (-> Nurse (Effect Unit [] [Logger.info])))
      (define call-helper [nurse]
        (send-log nurse.ssn))
    `);
    expect(viaHelper.ok).toBe(false);
    expect(viaHelper.diagnostics).toHaveLength(1);
    expect(viaHelper.diagnostics[0]!.code).toBe("flow/level-violation");
  });

  test("8. unknown security level in (Classified T Level) reports flow/unknown-level", () => {
    const result = check(`
      (lattice Sensitivity [Public < Internal])
      (type Bad {:secret (Classified String TopSecret)})
    `);
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]!.code).toBe("flow/unknown-level");
    expect(result.diagnostics[0]!.actualLevel).toBe("TopSecret");
  });

  test("9. stripLatticeFormsForRuntime removes lattice declarations and erases Classified to T", () => {
    const source = `
      ${healthcarePrelude}

      (: log-nurse (-> Nurse (Effect Unit [] [Compliance.redact Logger.info])))
      (define log-nurse [nurse]
        (do! [safe-ssn (Compliance.redact nurse.ssn)
              out (Logger.info safe-ssn)]
          out))
    `;

    const raw = parse(source);
    const stripped = stripLatticeFormsForRuntime(raw);
    const printed = formatSExprMany(stripped);

    expect(printed).not.toContain("(lattice");
    expect(printed).not.toContain("Classified");
    expect(printed).toContain(":name String");
    expect(printed).toContain(":ssn String");
    expect(printed).toContain("(: redact (-> String (Effect String [] [])))");
    expect(printed).toContain("(: info (-> String (Effect Unit [] [])))");

    // Erased program typechecks cleanly under Forma's HM + Effect checker with zero runtime overhead.
    const hmResult = Effect.runSync(Effect.result(inferSource(printed)));
    expect(hmResult._tag).toBe("Success");
  });

  test("10. parseLatticeDecl supports prefix and nested partial-order clauses", () => {
    const parsed = parseLatticeDecl(
      parse(`(lattice Perms [(< Public Internal) (< Internal PII) (< PII Secret)])`)[0]!,
    );
    expect(parsed.diagnostic).toBeUndefined();
    expect(parsed.lattice).toBeDefined();
    expect(parsed.lattice!.flowsTo("Public", "Secret")).toBe(true);
    expect(parsed.lattice!.flowsTo("Secret", "Public")).toBe(false);
  });
});
