import { Schema, type JsonSchema } from "effect";
import { describe, expect, it } from "vitest";
import {
  HOST_ABI_VERSION,
  SemanticJsonAbi as JsonAbi,
  JsonSemanticTypedValue,
  SEMANTIC_CAPABILITIES,
  SEMANTIC_CAPABILITY,
  SEMANTIC_OPERATIONS,
  SemanticJsonRequest,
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
import { SEMANTIC_MAX_LIMITS, SEMANTIC_MAX_VALUE_DEPTH } from "@forma-language/semantic";
import { SemanticHost as TsLanguageHost } from "../src/ts-host.js";
import type { LanguageHost, SemanticTypedValue } from "../src/types.js";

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

describe("Semantic host-contract", () => {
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
