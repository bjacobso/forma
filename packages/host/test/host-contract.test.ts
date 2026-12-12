import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Schema, type JsonSchema } from "effect";
import { describe, expect, it } from "vitest";
import {
  HOST_ABI_VERSION,
  HOST_CAPABILITIES,
  HOST_OPERATIONS,
  JsonAbi,
  JsonRequest,
  JsonSemanticTypedValue,
  SEMANTIC_CAPABILITIES,
  SEMANTIC_CAPABILITY,
  SEMANTIC_OPERATIONS,
  SemanticJsonRequest,
  hostAbiSchema,
  semanticAbiSchema,
  semanticCapabilitiesFor,
} from "../src/json-abi.js";
import {
  decodeSemanticLimits,
  decodeSemanticRevisionHandle,
  decodeSemanticTypedValue,
  decodeSemanticValueDomain,
  encodeSemanticTypedValue,
} from "../src/abi-projections.js";
import { SEMANTIC_MAX_LIMITS, SEMANTIC_MAX_VALUE_DEPTH } from "../src/semantic/contract.js";
import { TsLanguageHost } from "../src/ts-host.js";
import type { LanguageHost, SemanticTypedValue, SyntaxIdentity } from "../src/types.js";

const send = (abi: JsonAbi, input: unknown) => abi.handleJson(JSON.stringify(input));

// Compare the actual schema trees after resolving local references. Remember
// pairs so recursive value/type schemas are compared without infinite expansion.
function expectEquivalent(left: JsonSchema.Document<"draft-2020-12">, right: JsonSchema.Document<"draft-2020-12">) {
  const seen = new WeakMap<object, WeakSet<object>>();
  const dereference = (value: unknown, document: typeof left): unknown => {
    if (value && typeof value === "object" && "$ref" in value) {
      expect(Object.keys(value)).toEqual(["$ref"]);
      const ref = String(value.$ref);
      expect(ref.startsWith("#/$defs/")).toBe(true);
      const definition = document.definitions[ref.slice("#/$defs/".length)];
      expect(definition, ref).toBeDefined();
      return definition;
    }
    return value;
  };
  const compare = (a: unknown, b: unknown): void => {
    a = dereference(a, left);
    b = dereference(b, right);
    if (!a || !b || typeof a !== "object" || typeof b !== "object") {
      expect(a).toEqual(b);
      return;
    }
    if (seen.get(a)?.has(b)) return;
    if (!seen.has(a)) seen.set(a, new WeakSet());
    seen.get(a)!.add(b);
    expect(Array.isArray(a)).toBe(Array.isArray(b));
    expect(Object.keys(a).sort()).toEqual(Object.keys(b).sort());
    for (const key of Object.keys(a)) compare((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]);
  };
  compare(left.schema, right.schema);
}

describe("shared host contract", () => {
  it("snapshots the complete request/response schema", () => {
    const path = resolve(import.meta.dirname, "../../../conformance/host-abi/schema.json");
    const actual = JSON.stringify(hostAbiSchema(), null, 2) + "\n";
    if (process.env["FORMA_UPDATE_GOLDEN"] === "1") writeFileSync(path, actual);
    expect(actual).toBe(readFileSync(path, "utf8"));
    expect(HOST_CAPABILITIES).toEqual(HOST_OPERATIONS.map(operation => operation.name));
    expect(new Set(HOST_CAPABILITIES).size).toBe(HOST_CAPABILITIES.length);
    const schema = hostAbiSchema();
    expect(JSON.stringify(schema.requests)).toContain('"$ref":"#/$defs/TypeScheme"');
    expect(JSON.stringify(schema.responses.observe!.schema)).toContain('"$ref":"#/$defs/Diagnostic"');
    expect(Object.keys(schema.responses)).toEqual(HOST_CAPABILITIES);
    expect(JSON.stringify(schema.requests)).toContain('"pattern"');
    expect(HOST_OPERATIONS.find(op => op.name === "loadSource")!.sessionScope).toBe("required");
    expect(HOST_OPERATIONS.find(op => op.name === "symbolIndex")!.sessionScope).toBe("optional");
    expect(HOST_OPERATIONS.find(op => op.name === "version")!.sessionScope).toBe("none");
  });

  const fixtures = JSON.parse(readFileSync(resolve(import.meta.dirname, "../../../conformance/host-abi/cases.json"), "utf8"));
  it("preserves the inline schema semantics, including recursive definitions", () => {
    const inline = { referencePolicy: () => undefined };
    const schema = hostAbiSchema();
    expectEquivalent(schema.requests, Schema.toJsonSchemaDocument(JsonRequest, { ...inline, onExcessProperty: "error" }));
    for (const operation of HOST_OPERATIONS) {
      expectEquivalent(schema.responses[operation.name]!, Schema.toJsonSchemaDocument(operation.response, inline));
    }
  });
  for (const fixture of fixtures.cases) {
    it(`conformance: ${fixture.id}`, async () => {
      const result = await send(new JsonAbi(), fixture.request);
      expect(result).toMatchObject(fixture.expected);
      const operation = HOST_OPERATIONS.find(operation => operation.name === fixture.request.op)!;
      expect(() => Schema.decodeUnknownSync(Schema.toCodecJson(operation.response))(result)).not.toThrow();
    });
  }

  it("makes every advertised capability callable over JSON", async () => {
    for (const op of (await new TsLanguageHost().version()).capabilities) {
      const abi = new JsonAbi();
      const { sessionId } = (await send(abi, { op: "openSession" })).value as { sessionId: string };
      await send(abi, { op: "loadSource", sessionId, sourceId: "main.lisp", source: "(export answer) (define answer 42)" });
      const { identity } = await abi.host.identifySyntax({ source: "42" });
      const fields: Record<string, object> = {
        version: {}, openSession: {}, emitBackends: {}, editScriptSchema: {},
        describe: { sessionId }, configureSession: { sessionId }, closeSession: { sessionId }, resetSession: { sessionId }, sessionInfo: { sessionId },
        loadSource: { sessionId, sourceId: "other.lisp", source: "42" },
        loadSourceBundle: { sessionId, sources: [{ sourceId: "other.lisp", source: "42" }] },
        evaluateInSession: { sessionId, source: "42" },
        checkedRun: { sessionId, source: "42", grants: [] },
        replSubmit: { sessionId, source: "42" },
        emit: { sessionId, sourceId: "main.lisp" }, emitMany: { sessionId, sourceId: "main.lisp" },
        artifactSummary: { sessionId, sourceId: "main.lisp" },
        moduleGraph: { sessionId, sourceId: "main.lisp" }, linkEffectModules: { sessionId, sourceId: "main.lisp" },
        describeNodes: { source: "42", identity, ids: [identity.nodes[0]!.id] },
        applyEditScript: { source: "42", script: { version: 1, ops: [] } },
        outlineToSource: { items: [] }, releaseValue: { sessionId, valueRefs: [] },
        projectValue: { value: { kind: "int", value: 42 }, projections: ["printed"] },
        getDefinition: { sessionId, target: "answer" },
        findDependents: { sessionId, target: "answer", transitive: true },
        findDependencies: { sessionId, target: "answer" },
        queryByCapability: { sessionId, capability: "Users" },
        queryByError: { sessionId, error: "NotFound" },
        listBranches: { sessionId },
        getSnapshot: { sessionId, branch: "main" },
      };
      if (op === "diffSnapshots" || op === "submitTransaction") {
        const snap = (await send(abi, { op: "getSnapshot", sessionId, branch: "main" })).value as { snapshot: { hash: string } };
        fields[op] = op === "diffSnapshots"
          ? { sessionId, from: snap.snapshot.hash, to: snap.snapshot.hash }
          : { sessionId, branch: "main", baseSnapshot: snap.snapshot.hash, operationClass: "impl-edit", operations: [] };
      }
      if (["callValue", "resumeHostCall", "abortEvaluation"].includes(op)) {
        if (op === "callValue") {
          const state = (await send(abi, { op: "evaluateInSession", sessionId, source: "(fn [x] x)", retainValues: "functions" })).value as { result: { value: { valueRef: string } } };
          fields[op] = { sessionId, valueRef: state.result.value.valueRef, args: [{ kind: "int", value: 42 }] };
        } else {
          await send(abi, { op: "configureSession", sessionId, hostBuiltins: [{ name: "ping", arity: 0 }] });
          const state = (await send(abi, { op: "evaluateInSession", sessionId, source: "(ping)" })).value as { evaluationId: string; call: { callId: string; evaluationId: string } };
          fields[op] = { sessionId, evaluationId: state.call.evaluationId, ...(op === "resumeHostCall" ? { callId: state.call.callId, result: { ok: true, value: { kind: "int", value: 42 } } } : {}) };
        }
      }
      const input = { op, abiVersion: HOST_ABI_VERSION, ...(fields[op] ?? { source: "42" }) };
      expect(() => Schema.decodeUnknownSync(JsonRequest)(input, { onExcessProperty: "error" }), op).not.toThrow();
      const result = await send(abi, input);
      expect(result, `${op}: ${JSON.stringify(result)}`).toMatchObject({ ok: true });
      expect(JSON.parse(JSON.stringify(result))).toEqual(result);
    }
  });

  it("returns the host description over JSON and validates its structured response", async () => {
    const abi = new JsonAbi();
    const { sessionId } = await abi.host.openSession();
    try {
      const source = readFileSync(new URL("../../../conformance/embedding/items.lisp", import.meta.url), "utf8");
      await abi.host.loadSource({ sessionId, sourceId: "items.lisp", source });
      const expected = await abi.host.describe({ sessionId });
      // A JSON session must be opened through the ABI so its scope is registered.
      const opened = await send(abi, { op: "openSession" });
      const jsonSession = (opened.value as { sessionId: string }).sessionId;
      await send(abi, { op: "loadSource", sessionId: jsonSession, sourceId: "items.lisp", source });
      const response = await send(abi, { op: "describe", sessionId: jsonSession });
      expect(response).toEqual({ ok: true, value: expected, diagnostics: [] });
      expect(() => Schema.decodeUnknownSync(HOST_OPERATIONS.find(operation => operation.name === "describe")!.response)(response)).not.toThrow();
      await send(abi, { op: "closeSession", sessionId: jsonSession });
    } finally { await abi.host.closeSession({ sessionId }); }
  });

  it("observes with caller identities and the programmatic evaluation options", async () => {
    const abi = new JsonAbi();
    const source = "42";
    const { identity } = await abi.host.identifySyntax({ source, idPrefix: "author" });
    const input = { source, observe: { identity, maxRecords: 1 }, typePolicy: { defaultBuiltinScheme: "none" as const }, resultProjection: ["printed" as const] };
    const expected = await abi.host.observe(input);
    expect(await send(abi, { op: "observe", ...input })).toMatchObject({ ok: true, value: expected });
  });

  it("describes and renames a binding using JSON node ids", async () => {
    const abi = new JsonAbi();
    const source = "(define answer 42)\nanswer";
    const identified = await send(abi, { op: "identifySyntax", source, sourceId: "rename.lisp" });
    expect(identified).toMatchObject({ ok: true, diagnostics: [] });
    const { identity } = identified.value as { identity: SyntaxIdentity };
    const binding = identity.nodes.find(node => source.slice(node.span.start, node.span.end) === "answer")!;
    expect(await send(abi, { op: "describeNodes", source, identity, ids: [binding.id] })).toMatchObject({ ok: true, value: { nodes: [{ id: binding.id, text: "answer" }] } });
    const edited = await send(abi, { op: "applyEditScript", source, sourceId: "rename.lisp", identity, script: { version: 1, ops: [{ op: "rename", target: binding.id, to: "result" }] } });
    expect(edited).toMatchObject({ ok: true, value: { ok: true, source: "(define result 42)\nresult" }, diagnostics: [] });
    expect(await send(abi, { op: "typecheck", source: (edited.value as { source: string }).source })).toMatchObject({ ok: true, diagnostics: [] });
  });

  it("negotiates semver majors and strictly decodes editor inputs", async () => {
    const abi = new JsonAbi();
    for (const abiVersion of [undefined, "0.1.0", "0.99.0", "0.2.0-beta.1+build"]) {
      expect(await send(abi, { op: "version", ...(abiVersion ? { abiVersion } : {}) })).toMatchObject({ ok: true });
    }
    expect((await abi.host.version()).hostAbiVersion).toBe(HOST_ABI_VERSION);
    expect(await send(abi, { op: "version", abiVersion: "1.0.0" })).toMatchObject({ ok: false, diagnostics: [{ code: "abi/version-mismatch" }] });
    for (const abiVersion of [1, "0.2", "01.2.0", "0.2.0-01", "0.2.0\n"]) {
      expect(await send(abi, { op: "version", abiVersion })).toMatchObject({ ok: false, diagnostics: [{ code: "abi/invalid-request" }] });
    }
    for (const input of [
      { op: "identifySyntax", source: "42", previous: { source: "42", identity: {} } },
      { op: "describeNodes", source: "42", identity: {}, ids: [] },
      { op: "outlineToSource", items: [{ id: "x", text: "42", children: [], extra: true }] },
      { op: "symbolIndex", source: "42", extra: true },
    ]) expect(await send(abi, input)).toMatchObject({ ok: false, diagnostics: [{ code: "abi/invalid-request" }] });
    expect(await send(abi, { op: "applyEditScript", source: "42", script: {} })).toMatchObject({ ok: false, value: { ok: false }, diagnostics: [{ code: "edit-script/invalid" }] });
  });

  it("exposes semantic ABI schema, recursive value definitions, and feature discovery", async () => {
    const schema = semanticAbiSchema();
    expect(schema.abiVersion).toBe(HOST_ABI_VERSION);
    expect(schema.capability).toBe(SEMANTIC_CAPABILITY);
    expect(SEMANTIC_CAPABILITIES).toEqual([
      "semantic_pin",
      "semantic_inspect",
      "semantic_try",
      "semantic_compare",
      "semantic_discard",
      "semantic_distinguish",
      "semantic_propose",
    ]);
    expect(Object.keys(schema.responses)).toEqual(SEMANTIC_CAPABILITIES);
    for (const op of SEMANTIC_OPERATIONS) {
      expect(op.sessionScope).toBe("required");
    }
    expect(JSON.stringify(schema.requests)).toContain('"$ref":"#/$defs/SemanticTypedValue"');
    expect(JSON.stringify(schema.requests)).toContain('"$ref":"#/$defs/SemanticRevisionHandle"');
    expect(JSON.stringify(schema.requests)).toContain('"$ref":"#/$defs/SemanticValueDomain"');
    expect(JSON.stringify(schema.responses.semantic_compare!.schema)).toContain('"$ref":"#/$defs/SemanticCompareReport"');
    expect(JSON.stringify(schema.responses.semantic_distinguish!.schema)).toContain('"$ref":"#/$defs/SemanticDistinguishReport"');
    expect(JSON.stringify(schema.responses.semantic_propose!.schema)).toContain('"$ref":"#/$defs/SemanticReviewProposal"');

    const inline = { referencePolicy: () => undefined };
    expectEquivalent(schema.requests, Schema.toJsonSchemaDocument(SemanticJsonRequest, { ...inline, onExcessProperty: "error" }));
    for (const operation of SEMANTIC_OPERATIONS) {
      expectEquivalent(schema.responses[operation.name]!, Schema.toJsonSchemaDocument(operation.response, inline));
    }

    // Adapter without optional semantic methods advertises no semantic capabilities.
    const minimalHost: LanguageHost = Object.assign(Object.create(new TsLanguageHost()), {
      semanticPin: undefined,
      semanticInspect: undefined,
      semanticTry: undefined,
      semanticCompare: undefined,
      semanticDiscard: undefined,
      semanticDistinguish: undefined,
      semanticPropose: undefined,
    });
    expect(semanticCapabilitiesFor(minimalHost)).toEqual([]);
    const minimalVersion = (await send(new JsonAbi(minimalHost as TsLanguageHost), { op: "version" })).value as { capabilities: string[] };
    expect(minimalVersion.capabilities).not.toContain(SEMANTIC_CAPABILITY);

    // Partial adapter advertises only the operations it implements, not the full "semantic" flag.
    const partialHost: LanguageHost = Object.assign(Object.create(minimalHost), {
      semanticPin: async () => ({ ok: false as const, code: "semantic/internal-error" as const, message: "stub", diagnostics: [] }),
    });
    expect(semanticCapabilitiesFor(partialHost)).toEqual(["semantic_pin"]);

    // Default TsLanguageHost implements all 7 optional semantic methods and advertises "semantic" plus all 7 capabilities.
    const defaultHost = new TsLanguageHost();
    expect(semanticCapabilitiesFor(defaultHost)).toEqual([SEMANTIC_CAPABILITY, ...SEMANTIC_CAPABILITIES]);
    const fullVersion = (await send(new JsonAbi(defaultHost), { op: "version" })).value as { capabilities: string[] };
    expect(fullVersion.capabilities).toContain(SEMANTIC_CAPABILITY);
    for (const cap of SEMANTIC_CAPABILITIES) {
      expect(fullVersion.capabilities).toContain(cap);
    }
  });

  it("round-trips SemanticTypedValue losslessly and rejects unsupported or malformed values", () => {
    const complex: SemanticTypedValue = {
      kind: "record",
      entries: [
        { key: "z-variant", value: { kind: "variant", tag: "Ok", payload: { kind: "some", value: { kind: "float", value: -0 } } } },
        { key: "a-nil", value: { kind: "nil" } },
        { key: "b-bool", value: { kind: "bool", value: true } },
        { key: "c-int", value: { kind: "int", value: 7501 } },
        { key: "d-float", value: { kind: "float", value: 75.01 } },
        { key: "e-str", value: { kind: "string", value: "meals" } },
        { key: "f-kw", value: { kind: "keyword", value: "meals" } },
        { key: "g-sym", value: { kind: "symbol", value: "meals" } },
        { key: "h-list", value: { kind: "list", items: [{ kind: "int", value: 1 }, { kind: "none" }] } },
        { key: "i-vec", value: { kind: "vector", items: [{ kind: "variant", tag: "Unit" }] } },
        {
          key: "j-map",
          value: {
            kind: "map",
            entries: [
              { key: { kind: "keyword", value: "b" }, value: { kind: "int", value: 2 } },
              { key: { kind: "keyword", value: "a" }, value: { kind: "int", value: 1 } },
            ],
          },
        },
      ],
    };

    const encoded = encodeSemanticTypedValue(complex);
    const wire = JSON.parse(JSON.stringify(encoded));
    const schemaDecoded = Schema.decodeUnknownSync(JsonSemanticTypedValue)(wire, { onExcessProperty: "error" });
    const decoded = decodeSemanticTypedValue(schemaDecoded);
    expect(decoded.ok).toBe(true);
    if (decoded.ok) {
      expect(decoded.value).toEqual(encoded);
      // Record keys are canonically sorted and -0 is normalized to +0.
      if (decoded.value.kind === "record") {
        expect(decoded.value.entries.map(e => e.key)).toEqual([
          "a-nil", "b-bool", "c-int", "d-float", "e-str", "f-kw", "g-sym", "h-list", "i-vec", "j-map", "z-variant",
        ]);
        const variantEntry = decoded.value.entries.find(e => e.key === "z-variant")!.value;
        if (variantEntry.kind === "variant" && variantEntry.payload?.kind === "some" && variantEntry.payload.value.kind === "float") {
          expect(Object.is(variantEntry.payload.value.value, 0)).toBe(true);
        }
      }
    }

    // Unsupported pure comparison kinds fail closed.
    for (const bad of [{ kind: "function" }, { kind: "opaque", tag: "x" }, { kind: "resource" }]) {
      const res = decodeSemanticTypedValue(bad);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.issues[0]!.code).toBe("semantic/unsupported-value");
    }

    // Non-finite floats, unsafe integers, and duplicate keys fail closed.
    for (const bad of [
      { kind: "float", value: Number.NaN },
      { kind: "float", value: Number.POSITIVE_INFINITY },
      { kind: "int", value: Number.MAX_SAFE_INTEGER + 1 },
      { kind: "int", value: 1.5 },
      { kind: "record", entries: [{ key: "a", value: { kind: "nil" } }, { key: "a", value: { kind: "nil" } }] },
    ]) {
      const res = decodeSemanticTypedValue(bad);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.issues[0]!.code).toBe("semantic/invalid-value");
    }

    // Nesting depth > SEMANTIC_MAX_VALUE_DEPTH fails with semantic/limit-exceeded.
    let deep: SemanticTypedValue = { kind: "nil" };
    for (let i = 0; i <= SEMANTIC_MAX_VALUE_DEPTH + 1; i++) {
      deep = { kind: "some", value: deep };
    }
    const deepRes = decodeSemanticTypedValue(deep);
    expect(deepRes.ok).toBe(false);
    if (!deepRes.ok) expect(deepRes.issues[0]!.code).toBe("semantic/limit-exceeded");

    // Revision handles and limits validation.
    const validHandle = {
      id: "rev-1",
      graphDigest: `graph:v1:${"a".repeat(64)}`,
      profileDigest: `profile:v1:${"b".repeat(64)}`,
    };
    expect(decodeSemanticRevisionHandle(validHandle)).toEqual({ ok: true, value: validHandle });
    for (const badHandle of [
      null,
      { ...validHandle, id: "   " },
      { ...validHandle, graphDigest: "graph:v1:short" },
      { ...validHandle, profileDigest: "sha256:bad" },
      { ...validHandle, extra: true },
    ]) {
      expect(decodeSemanticRevisionHandle(badHandle).ok).toBe(false);
    }

    expect(decodeSemanticLimits({ maxCases: SEMANTIC_MAX_LIMITS.maxCases }).ok).toBe(true);
    const overLimit = decodeSemanticLimits({ maxCases: SEMANTIC_MAX_LIMITS.maxCases + 1 });
    expect(overLimit.ok).toBe(false);
    if (!overLimit.ok) expect(overLimit.issues[0]!.code).toBe("semantic/limit-exceeded");

    // Value domains validation.
    expect(decodeSemanticValueDomain({ kind: "int", min: 0, max: 100 }).ok).toBe(true);
    expect(decodeSemanticValueDomain({ kind: "int", min: 10, max: 5 }).ok).toBe(false);
    expect(decodeSemanticValueDomain({ kind: "finite", values: [] }).ok).toBe(false);
  });
});
