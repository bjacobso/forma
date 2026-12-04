import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openNodeEvidenceCache } from "../src/node/evidence-store.js";
import { parse, toSExprMany } from "../src/reader/index.js";
import {
  computeExecutableHash,
  hashSingleDefinition,
} from "../src/store/def-hash.js";
import {
  EVIDENCE_FORMAT_VERSION,
  EvidenceCache,
  cachedArtifact,
  cachedTypecheck,
  createArtifactEvidenceKey,
  createTypecheckEvidenceKey,
  createVerificationEvidenceKey,
  hashEvidenceKey,
  serializeEvidenceKey,
  type EvidenceKey,
  type VerificationEvidencePayload,
} from "../src/store/evidence-cache.js";
import { buildDefinitionIndexFromSources } from "../src/store/index-builder.js";
import {
  computeInputDigest,
  defaultArtifactToolchain,
  defaultTypecheckToolchain,
} from "../src/store/toolchain-digest.js";
import {
  DEF_HASH_VERSION,
  EXEC_HASH_VERSION,
  type OpaqueBoundaryRef,
} from "../src/store/types.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "forma-exec-hash-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function singleDef(source: string, name: string, options = {}) {
  const index = buildDefinitionIndexFromSources([{ id: "main.lisp", source }], options);
  const hash = index.bindings.get(name);
  expect(hash, `expected definition '${name}' in index`).toBeDefined();
  const record = index.definitions.get(hash!);
  expect(record).toBeDefined();
  expect(record!.executableHash).toMatch(new RegExp(`^${EXEC_HASH_VERSION}:[0-9a-f]{64}$`));
  return { hash: hash!, executableHash: record!.executableHash!, record: record!, index };
}

describe("RFC 0029 executable-vs-contract hash separation", () => {
  it("produces tagged exec:v1 hashes alongside def:v1 hashes and keeps store modules browser-safe", () => {
    const def = singleDef(`(define (add x y) (+ x y))`, "add");
    expect(def.hash).toMatch(new RegExp(`^${DEF_HASH_VERSION}:[0-9a-f]{64}$`));
    expect(def.executableHash).toMatch(new RegExp(`^${EXEC_HASH_VERSION}:[0-9a-f]{64}$`));
    expect(def.executableHash).not.toBe(def.hash);

    const storeDir = resolve(import.meta.dirname, "../src/store");
    for (const file of ["types.ts", "def-hash.ts", "evidence-cache.ts"]) {
      const source = readFileSync(join(storeDir, file), "utf8");
      expect(source).not.toMatch(/from\s+["']node:/);
    }
  });

  it("changes defHash without changing executableHash on contract-only, signature, ascription, and law edits", () => {
    // 1. Top-level type signature change on identical executable body
    const intSig = singleDef(
      `
      (: id (-> Int Int))
      (define (id x) x)
      `,
      "id",
    );
    const strSig = singleDef(
      `
      (: id (-> String String))
      (define (id x) x)
      `,
      "id",
    );
    const untyped = singleDef(`(define (id x) x)`, "id");

    expect(intSig.hash).not.toBe(strSig.hash);
    expect(intSig.hash).not.toBe(untyped.hash);
    expect(intSig.executableHash).toBe(strSig.executableHash);
    expect(intSig.executableHash).toBe(untyped.executableHash);

    // 2. Inline type ascription change
    const ascribed = singleDef(`(define (inc x) (: (+ x 1) Int))`, "inc");
    const plain = singleDef(`(define (inc x) (+ x 1))`, "inc");
    expect(ascribed.hash).not.toBe(plain.hash);
    expect(ascribed.executableHash).toBe(plain.executableHash);

    // 3. Contract/law/refinement metadata on raw form SExpr
    const formV1 = singleDef(
      `(form (account balance :invariant (>= balance 0) :law (non-negative balance)) {:balance balance})`,
      "account",
      { typecheck: false },
    );
    const formV2 = singleDef(
      `(form (account balance :invariant (> balance 0) :law (strictly-positive balance) :requires (valid? balance)) {:balance balance})`,
      "account",
      { typecheck: false },
    );
    const formWithNestedClause = singleDef(
      `(form (account balance (invariant (>= balance 0)) (law (non-negative balance))) {:balance balance})`,
      "account",
      { typecheck: false },
    );
    expect(formV1.hash).not.toBe(formV2.hash);
    expect(formV1.hash).not.toBe(formWithNestedClause.hash);
    expect(formV1.executableHash).toBe(formV2.executableHash);
    expect(formV1.executableHash).toBe(formWithNestedClause.executableHash);

    // 4. Explicit contracts field on DefinitionHashInput
    const raw = toSExprMany(parse(`(define (double x) (* x 2))`).redTree, "main.lisp")[0]!;
    const recNoContracts = hashSingleDefinition({
      qualifiedName: "main.lisp::double",
      name: "double",
      moduleId: "main.lisp",
      kind: "define",
      rawExpr: raw,
      meta: { displayName: "double", qualifiedName: "main.lisp::double", moduleId: "main.lisp" },
    });
    const recWithContracts = hashSingleDefinition({
      qualifiedName: "main.lisp::double",
      name: "double",
      moduleId: "main.lisp",
      kind: "define",
      rawExpr: raw,
      contracts: ["(ensures (= (double x) (+ x x)))"],
      meta: { displayName: "double", qualifiedName: "main.lisp::double", moduleId: "main.lisp" },
    });
    expect(recNoContracts.hash).not.toBe(recWithContracts.hash);
    expect(recNoContracts.executableHash).toBe(recWithContracts.executableHash);
    expect(
      computeExecutableHash({
        qualifiedName: "main.lisp::double",
        name: "double",
        moduleId: "main.lisp",
        kind: "define",
        rawExpr: raw,
        contracts: ["(ensures (>= (double x) 0))"],
        meta: { displayName: "double", qualifiedName: "main.lisp::double", moduleId: "main.lisp" },
      }),
    ).toBe(recNoContracts.executableHash);

    // 5. Opaque boundary signature-only change vs runtimeDigest change
    const opaqueSig1 = new Map<string, OpaqueBoundaryRef>([
      [
        "ext-fetch",
        {
          kind: "external-package",
          name: "ext-fetch",
          signature: "(-> String String)",
          runtimeDigest: "npm:undici@7.0.0#sha256-aaa",
        },
      ],
    ]);
    const opaqueSig2 = new Map<string, OpaqueBoundaryRef>([
      [
        "ext-fetch",
        {
          kind: "external-package",
          name: "ext-fetch",
          signature: "(-> Url (Effect String [HttpError]))",
          runtimeDigest: "npm:undici@7.0.0#sha256-aaa",
        },
      ],
    ]);
    const opaqueRuntimeBump = new Map<string, OpaqueBoundaryRef>([
      [
        "ext-fetch",
        {
          kind: "external-package",
          name: "ext-fetch",
          signature: "(-> String String)",
          runtimeDigest: "npm:undici@7.1.0#sha256-bbb",
        },
      ],
    ]);
    const loadSrc = `(define (load url) (ext-fetch url))`;
    const o1 = singleDef(loadSrc, "load", { typecheck: false, opaqueBoundaries: opaqueSig1 });
    const o2 = singleDef(loadSrc, "load", { typecheck: false, opaqueBoundaries: opaqueSig2 });
    const o3 = singleDef(loadSrc, "load", { typecheck: false, opaqueBoundaries: opaqueRuntimeBump });

    expect(o1.hash).not.toBe(o2.hash);
    expect(o1.executableHash).toBe(o2.executableHash);
    expect(o1.hash).not.toBe(o3.hash);
    expect(o1.executableHash).not.toBe(o3.executableHash);
  });

  it("propagates contract-only vs body changes accurately across dependencies and cyclic SCCs", () => {
    // Dependency contract-only edit: caller defHash changes, caller executableHash preserved
    const depContractV1 = buildDefinitionIndexFromSources([
      {
        id: "app.lisp",
        source: `
          (: helper (-> Int Int))
          (define (helper x) (+ x 1))
          (define (caller y) (helper y))
        `,
      },
    ]);
    const depContractV2 = buildDefinitionIndexFromSources([
      {
        id: "app.lisp",
        source: `
          (define (helper x) (+ x 1))
          (define (caller y) (helper y))
        `,
      },
    ]);
    const callerV1 = depContractV1.definitions.get(depContractV1.bindings.get("caller")!)!;
    const callerV2 = depContractV2.definitions.get(depContractV2.bindings.get("caller")!)!;
    expect(callerV1.hash).not.toBe(callerV2.hash);
    expect(callerV1.executableHash).toBe(callerV2.executableHash);

    // Dependency body edit: BOTH caller defHash and caller executableHash change
    const depBodyV2 = buildDefinitionIndexFromSources([
      {
        id: "app.lisp",
        source: `
          (: helper (-> Int Int))
          (define (helper x) (+ x 2))
          (define (caller y) (helper y))
        `,
      },
    ]);
    const callerBodyV2 = depBodyV2.definitions.get(depBodyV2.bindings.get("caller")!)!;
    expect(callerV1.hash).not.toBe(callerBodyV2.hash);
    expect(callerV1.executableHash).not.toBe(callerBodyV2.executableHash);

    // Mutually recursive SCC: signature-only edit changes defHash, preserves executableHash
    const sccUntyped = buildDefinitionIndexFromSources([
      {
        id: "parity.lisp",
        source: `
          (define (even? n) (if (= n 0) true (odd? (- n 1))))
          (define (odd? n) (if (= n 0) false (even? (- n 1))))
        `,
      },
    ]);
    const sccTyped = buildDefinitionIndexFromSources([
      {
        id: "parity.lisp",
        source: `
          (: even? (-> Int Bool))
          (define (even? n) (if (= n 0) true (odd? (- n 1))))
          (: odd? (-> Int Bool))
          (define (odd? n) (if (= n 0) false (even? (- n 1))))
        `,
      },
    ]);
    const evenUntyped = sccUntyped.definitions.get(sccUntyped.bindings.get("even?")!)!;
    const evenTyped = sccTyped.definitions.get(sccTyped.bindings.get("even?")!)!;
    expect(evenUntyped.hash).not.toBe(evenTyped.hash);
    expect(evenUntyped.executableHash).toBe(evenTyped.executableHash);

    // Mutually recursive SCC body edit invalidates both
    const sccMutated = buildDefinitionIndexFromSources([
      {
        id: "parity.lisp",
        source: `
          (define (even? n) (if (= n 0) true (odd? (- n 2))))
          (define (odd? n) (if (= n 0) false (even? (- n 1))))
        `,
      },
    ]);
    const evenMut = sccMutated.definitions.get(sccMutated.bindings.get("even?")!)!;
    expect(evenUntyped.hash).not.toBe(evenMut.hash);
    expect(evenUntyped.executableHash).not.toBe(evenMut.executableHash);
  });

  it("invalidates both defHash and executableHash on implementation body or languageProfile changes", () => {
    const add = singleDef(`(define (op x y) (+ x y))`, "op");
    const sub = singleDef(`(define (op x y) (- x y))`, "op");
    expect(add.hash).not.toBe(sub.hash);
    expect(add.executableHash).not.toBe(sub.executableHash);

    const first = singleDef(`(define (pick x y) x)`, "pick");
    const second = singleDef(`(define (pick x y) y)`, "pick");
    expect(first.hash).not.toBe(second.hash);
    expect(first.executableHash).not.toBe(second.executableHash);

    const prof1 = singleDef(`(define (f x) (+ x 1))`, "f", { languageProfile: "forma-core-v1" });
    const prof2 = singleDef(`(define (f x) (+ x 1))`, "f", { languageProfile: "forma-core-v2" });
    expect(prof1.hash).not.toBe(prof2.hash);
    expect(prof1.executableHash).not.toBe(prof2.executableHash);

    const formBody1 = singleDef(`(form (widget name) {:name name})`, "widget", { typecheck: false });
    const formBody2 = singleDef(`(form (widget name) {:title name})`, "widget", { typecheck: false });
    expect(formBody1.hash).not.toBe(formBody2.hash);
    expect(formBody1.executableHash).not.toBe(formBody2.executableHash);
  });

  it("preserves both defHash and executableHash on comment, formatting, docstring, and rename-only edits", () => {
    const base = singleDef(
      `(define (calc x y) (let [sum (+ x y) dbl (* sum 2)] {:a dbl :b x}))`,
      "calc",
    );
    const edited = singleDef(
      `
      ; Comment describing compute
      (define (compute   p
                         q)
        "Doubles the sum and pairs with the first arg"
        ; Inline comment
        (let [s (+ p q)
              d (* s 2)]
          {:b p :a d}))
      `,
      "compute",
    );
    expect(edited.hash).toBe(base.hash);
    expect(edited.executableHash).toBe(base.executableHash);

    // Mutually recursive SCC rename + reorder preserves both
    const scc1 = buildDefinitionIndexFromSources([
      {
        id: "p.lisp",
        source: `
          (define (even? n) (if (= n 0) true (odd? (- n 1))))
          (define (odd? n) (if (= n 0) false (even? (- n 1))))
        `,
      },
    ]);
    const scc2 = buildDefinitionIndexFromSources([
      {
        id: "p.lisp",
        source: `
          (define (is-odd k) (if (= k 0) false (is-even (- k 1))))
          (define (is-even m) (if (= m 0) true (is-odd (- m 1))))
        `,
      },
    ]);
    const e1 = scc1.definitions.get(scc1.bindings.get("even?")!)!;
    const e2 = scc2.definitions.get(scc2.bindings.get("is-even")!)!;
    expect(e2.hash).toBe(e1.hash);
    expect(e2.executableHash).toBe(e1.executableHash);
  });
});

describe("EvidenceCache separation: executableHash for artifacts vs defHash for typecheck/verification", () => {
  it("preserves artifact evidence across contract-only edits while invalidating typecheck and verification", () => {
    const cache = new EvidenceCache();
    const tcDigest = defaultTypecheckToolchain();
    const tsDigest = defaultArtifactToolchain("effect-ts");
    const verInputDigest = computeInputDigest({ maxSteps: 16 });

    // Version 1: (: inc (-> Int Int)) (define (inc x) (+ x 1))
    const v1 = singleDef(
      `
      (: inc (-> Int Int))
      (define (inc x) (+ x 1))
      `,
      "inc",
    );
    // Version 2: contract/annotation-only edit (inline ascription added; body unchanged)
    const v2 = singleDef(
      `
      (: inc (-> Int Int))
      (define (inc x) (: (+ x 1) Int))
      `,
      "inc",
    );
    // Version 3: implementation body edit (+ x 1 -> + x 2)
    const v3 = singleDef(
      `
      (: inc (-> Int Int))
      (define (inc x) (+ x 2))
      `,
      "inc",
    );

    expect(v1.hash).not.toBe(v2.hash);
    expect(v1.executableHash).toBe(v2.executableHash);
    expect(v1.executableHash).not.toBe(v3.executableHash);

    let typecheckRuns = 0;
    let emitRuns = 0;

    // Populate v1 evidence: typecheck (defHash), verification (defHash), artifact (executableHash)
    const tc1 = cachedTypecheck(cache, {
      defHash: v1.hash,
      toolchainDigest: tcDigest,
      compute: () => {
        typecheckRuns++;
        return { ok: true, signature: "(-> Int Int)", requirements: [], errors: [], diagnostics: [] };
      },
    });
    const art1 = cachedArtifact(cache, {
      defHash: v1.hash,
      executableHash: v1.executableHash,
      format: "effect-ts",
      toolchainDigest: tsDigest,
      emit: () => {
        emitRuns++;
        return "export const inc = (x: number) => x + 1;";
      },
    });
    const verKeyV1 = createVerificationEvidenceKey({
      defHash: v1.hash,
      toolchainDigest: tcDigest,
      inputDigest: verInputDigest,
    });
    cache.set<VerificationEvidencePayload>({
      formatVersion: EVIDENCE_FORMAT_VERSION,
      key: verKeyV1,
      trust: {
        producer: "forma-bounded-verifier",
        version: "0.3.0",
        profile: "finite-model-v1",
        deterministic: true,
      },
      payload: {
        result: "holds-in-model",
        bounds: { maxSteps: 16 },
        assumptions: ["finite-int-domain"],
      },
    });

    expect(tc1.hit).toBe(false);
    expect(art1.hit).toBe(false);
    expect(typecheckRuns).toBe(1);
    expect(emitRuns).toBe(1);

    // After contract-only edit (v2):
    // - typecheck MUST miss (defHash changed)
    const tc2 = cachedTypecheck(cache, {
      defHash: v2.hash,
      toolchainDigest: tcDigest,
      compute: () => {
        typecheckRuns++;
        return { ok: true, signature: "(-> Int Int)", requirements: [], errors: [], diagnostics: [] };
      },
    });
    expect(tc2.hit).toBe(false);
    expect(typecheckRuns).toBe(2);

    // - verification MUST miss (defHash changed)
    const verKeyV2 = createVerificationEvidenceKey({
      defHash: v2.hash,
      toolchainDigest: tcDigest,
      inputDigest: verInputDigest,
    });
    expect(cache.get<VerificationEvidencePayload>(verKeyV2)).toBeUndefined();

    // - artifact MUST HIT (executableHash unchanged!) — works with both { defHash, executableHash } and { executableHash }
    const art2 = cachedArtifact(cache, {
      defHash: v2.hash,
      executableHash: v2.executableHash,
      format: "effect-ts",
      toolchainDigest: tsDigest,
      emit: () => {
        emitRuns++;
        throw new Error("Should not re-emit artifact after contract-only edit");
      },
    });
    expect(art2.hit).toBe(true);
    expect(art2.record.payload.content).toBe(art1.record.payload.content);
    expect(emitRuns).toBe(1);

    const art2ExecOnly = cachedArtifact(cache, {
      executableHash: v2.executableHash,
      format: "effect-ts",
      toolchainDigest: tsDigest,
      emit: () => {
        emitRuns++;
        throw new Error("Should hit when keyed directly by executableHash");
      },
    });
    expect(art2ExecOnly.hit).toBe(true);
    expect(emitRuns).toBe(1);
    expect(cache.listByExecutableHash(v2.executableHash)).toHaveLength(1);

    // After implementation body edit (v3):
    // - artifact MUST miss (executableHash changed)
    const art3 = cachedArtifact(cache, {
      defHash: v3.hash,
      executableHash: v3.executableHash,
      format: "effect-ts",
      toolchainDigest: tsDigest,
      emit: () => {
        emitRuns++;
        return "export const inc = (x: number) => x + 2;";
      },
    });
    expect(art3.hit).toBe(false);
    expect(emitRuns).toBe(2);
  });

  it("keeps typecheck and verification keyed by defHash even if executableHash is attached, and preserves legacy EvidenceKey serialization", () => {
    const tcDigest = defaultTypecheckToolchain();
    const inputDigest = computeInputDigest();
    const defA = "def:v1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const defB = "def:v1:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const execSame = "exec:v1:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";

    // Typecheck / verification keys always serialize defHash, never executableHash
    const tcKeyA: EvidenceKey = {
      ...createTypecheckEvidenceKey({ defHash: defA, toolchainDigest: tcDigest, inputDigest }),
      executableHash: execSame,
    };
    const tcKeyB: EvidenceKey = {
      ...createTypecheckEvidenceKey({ defHash: defB, toolchainDigest: tcDigest, inputDigest }),
      executableHash: execSame,
    };
    expect(hashEvidenceKey(tcKeyA)).not.toBe(hashEvidenceKey(tcKeyB));
    expect(serializeEvidenceKey(tcKeyA)).toContain(defA);
    expect(serializeEvidenceKey(tcKeyA)).not.toContain(execSame);

    const verKeyA: EvidenceKey = {
      ...createVerificationEvidenceKey({ defHash: defA, toolchainDigest: tcDigest, inputDigest }),
      executableHash: execSame,
    };
    const verKeyB: EvidenceKey = {
      ...createVerificationEvidenceKey({ defHash: defB, toolchainDigest: tcDigest, inputDigest }),
      executableHash: execSame,
    };
    expect(hashEvidenceKey(verKeyA)).not.toBe(hashEvidenceKey(verKeyB));

    // Artifact keys with executableHash serialize executableHash (ignoring defHash)
    const artKeyA = createArtifactEvidenceKey({
      defHash: defA,
      executableHash: execSame,
      toolchainDigest: tcDigest,
      inputDigest,
    });
    const artKeyB = createArtifactEvidenceKey({
      defHash: defB,
      executableHash: execSame,
      toolchainDigest: tcDigest,
      inputDigest,
    });
    expect(hashEvidenceKey(artKeyA)).toBe(hashEvidenceKey(artKeyB));

    // Legacy artifact key without executableHash stays keyed by defHash and does not collide
    const legacyArtKey = createArtifactEvidenceKey({
      defHash: defA,
      toolchainDigest: tcDigest,
      inputDigest,
    });
    expect(serializeEvidenceKey(legacyArtKey)).toContain(defA);
    expect(hashEvidenceKey(legacyArtKey)).not.toBe(hashEvidenceKey(artKeyA));
  });

  it("reuses executableHash-keyed artifact evidence across fresh persistent FileEvidenceBackend instances", () => {
    const projectRoot = makeTempDir();
    const tsDigest = defaultArtifactToolchain("effect-ts");
    const v1 = singleDef(`(define (square x) (* x x))`, "square");
    const v2 = singleDef(
      `
      (: square (-> Int Int))
      (define (square x) (* x x))
      `,
      "square",
    );
    expect(v1.hash).not.toBe(v2.hash);
    expect(v1.executableHash).toBe(v2.executableHash);

    let emitRuns = 0;
    const cold = openNodeEvidenceCache({ rootDir: projectRoot });
    const first = cachedArtifact(cold.cache, {
      defHash: v1.hash,
      executableHash: v1.executableHash,
      format: "effect-ts",
      toolchainDigest: tsDigest,
      emit: () => {
        emitRuns++;
        return "export const square = (x: number) => x * x;";
      },
    });
    expect(first.hit).toBe(false);
    expect(emitRuns).toBe(1);

    // Fresh store instance after contract-only edit hits persisted artifact on disk
    const warm = openNodeEvidenceCache({ rootDir: projectRoot });
    const second = cachedArtifact(warm.cache, {
      defHash: v2.hash,
      executableHash: v2.executableHash,
      format: "effect-ts",
      toolchainDigest: tsDigest,
      emit: () => {
        emitRuns++;
        throw new Error("Expected disk cache hit for unchanged executableHash");
      },
    });
    expect(second.hit).toBe(true);
    expect(second.record.payload).toEqual(first.record.payload);
    expect(emitRuns).toBe(1);
  });
});
