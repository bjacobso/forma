import * as Schema from "effect/Schema";
import { Result, SchemaIssue } from "effect";
import type { Diagnostic } from "../diagnostic/diagnostic.js";
import type { JsonValue, PackageableDeclaration } from "./artifact.js";
import type { ValidatorInput } from "./validator-registry.js";

/** Existing recursive mechanics contracts, registered outside packaging. */
export function validateMechanicsPayload(input: ValidatorInput): readonly Diagnostic[] {
  return [
    ...validatePayloadContract(input.declaration, input.index),
    ...validateMechanicsPayloadShape(input.declaration, input.index),
  ];
}

type PayloadFieldKind = "array" | "object" | "string";

const str = Schema.String;
const strArray = Schema.Array(str);
const any = Schema.Unknown;
const obj = Schema.Record(str, any);
const tagged = <K extends string, F extends Schema.Struct.Fields>(kind: K, fields: F) =>
  Schema.Struct({ kind: Schema.Literal(kind), ...fields });

const schemaRef: Schema.Codec<unknown> = Schema.suspend(() => schemaNode);
const typeRef: Schema.Codec<unknown> = Schema.suspend(() => typeNode);
const valueRef: Schema.Codec<unknown> = Schema.suspend(() => valueNode);
const bodyRef: Schema.Codec<unknown> = Schema.suspend(() => bodyNode);
const combinatorArgRef: Schema.Codec<unknown> = Schema.suspend(() => combinatorArg);
const layerExprRef: Schema.Codec<unknown> = Schema.suspend(() => layerExpr);

const schemaVariants = [
  tagged("Primitive", { name: str }),
  tagged("Ref", { name: str }),
  tagged("Struct", { fields: Schema.Array(Schema.Struct({ name: str, schema: schemaRef })) }),
  tagged("Array", { item: schemaRef }),
  tagged("Optional", { item: schemaRef }),
  tagged("Map", { value: schemaRef }),
  tagged("Brand", { name: str, schema: schemaRef }),
  tagged("Literal", { values: Schema.Array(any) }),
  tagged("Tuple", { items: Schema.Array(schemaRef) }),
  tagged("Union", { variants: Schema.Array(schemaRef) }),
  tagged("TaggedUnion", {
    discriminator: str,
    variants: Schema.Array(Schema.Struct({ tag: str, schema: schemaRef })),
  }),
  tagged("Option", { item: typeRef }),
  tagged("RefCell", { item: typeRef }),
  tagged("Result", { success: typeRef, failure: typeRef }),
  tagged("Fiber", { success: typeRef, errors: strArray }),
  tagged("Stream", { item: typeRef, errors: strArray, requirements: strArray }),
  tagged("Function", { params: Schema.Array(typeRef), result: typeRef }),
  tagged("Annotated", { schema: schemaRef, metadata: obj }),
] as const;

const schemaNode = Schema.Union(schemaVariants);

const effectVar = tagged("Var", { name: str });
const effectTypeNode = tagged("Effect", {
  success: typeRef,
  errors: strArray,
  requirements: strArray,
  errorVariables: Schema.optional(Schema.Array(effectVar)),
  requirementVariables: Schema.optional(Schema.Array(effectVar)),
});

const typeNode = Schema.Union([
  effectTypeNode,
  tagged("Match", { param: str, arms: Schema.Array(Schema.Struct({ type: typeRef })) }),
  ...schemaVariants,
]);

const valueVariants = [
  tagged("Var", { name: str }),
  tagged("Literal", {}),
  tagged("List", { items: Schema.Array(valueRef) }),
  tagged("Vector", { items: Schema.Array(valueRef) }),
  tagged("Record", { entries: Schema.Array(Schema.Struct({ key: valueRef, value: valueRef })) }),
  tagged("Error", { errorType: str, payload: valueRef }),
  tagged("Expr", { source: obj }),
] as const;

const valueNode = Schema.Union(valueVariants);

const bindingNode = Schema.Struct({ name: str, value: bodyRef });
const body = <K extends string, F extends Schema.Struct.Fields>(kind: K, fields: F) =>
  Schema.Struct({ kind: Schema.Literal(kind), effect: Schema.optional(effectTypeNode), ...fields });

const bodyVariants = [
  body("Pure", { value: valueRef }),
  body("Succeed", { value: valueRef }),
  body("Fail", { error: Schema.Union([str, valueRef]) }),
  body("Catch", { body: bodyRef, errorType: str, binding: str, handler: bodyRef }),
  body("ServiceCall", { service: str, method: str, args: Schema.Array(valueRef) }),
  body("OperationCall", { operation: str, args: Schema.Array(valueRef) }),
  body("Bind", { value: bodyRef, body: Schema.optional(bodyRef) }),
  body("Do", {
    bindings: Schema.optional(Schema.Array(bindingNode)),
    body: Schema.optional(bodyRef),
    forms: Schema.optional(Schema.Array(bodyRef)),
  }),
  body("Let", { bindings: Schema.Array(bindingNode), body: bodyRef }),
  body("If", { condition: valueRef, then: bodyRef, else: bodyRef }),
  body("When", { condition: valueRef, body: bodyRef }),
  body("Unless", { condition: valueRef, body: bodyRef }),
  body("Cond", { clauses: Schema.Array(Schema.Struct({ condition: valueRef, body: bodyRef })) }),
  body("Match", {
    value: valueRef,
    arms: Schema.Array(Schema.Struct({ pattern: valueRef, body: bodyRef })),
  }),
  body("CatchTags", {
    body: bodyRef,
    handlers: Schema.Array(Schema.Struct({ errorType: str, binding: str, handler: bodyRef })),
  }),
  body("CatchAll", { body: bodyRef, binding: str, handler: bodyRef }),
  body("Combinator", {
    name: str,
    args: Schema.Array(combinatorArgRef),
    options: Schema.optional(Schema.Array(Schema.Struct({ key: str, value: valueRef }))),
  }),
] as const;

const bodyNode = Schema.Union(bodyVariants);

const combinatorArg = Schema.Union([
  ...valueVariants,
  tagged("Lambda", { params: strArray, body: bodyRef }),
  tagged("EffectVector", { items: Schema.Array(bodyRef) }),
  tagged("EffectRecord", { entries: Schema.Array(Schema.Struct({ key: str, value: bodyRef })) }),
  tagged("TypeArg", { type: typeRef }),
  ...bodyVariants,
]);

const layerExpr = Schema.Union([
  tagged("LayerRef", { name: str }),
  tagged("LayerMerge", { layers: Schema.Array(layerExprRef) }),
  tagged("LayerProvide", { layer: layerExprRef, dependencies: Schema.Array(layerExprRef) }),
  tagged("LayerProvideMerge", { layer: layerExprRef, dependencies: Schema.Array(layerExprRef) }),
]);

const layerImplementation = Schema.Union([
  tagged("Compose", { layer: layerExpr }),
  tagged("Service", {
    service: str,
    setup: Schema.Array(bindingNode),
    methods: Schema.Array(Schema.Struct({ name: str, params: strArray, body: bodyRef })),
  }),
]);

const paramNode = Schema.Struct({ name: str, type: typeNode });
const methodNode = Schema.Struct({ name: str, params: Schema.Array(paramNode), effect: effectTypeNode });
const schemaDefNested = Schema.Struct({ schema: schemaNode });

interface PayloadContract {
  readonly kind: string;
  readonly fields: Readonly<Record<string, PayloadFieldKind>>;
  readonly nested: Schema.Codec<unknown>;
}

const payloadContracts: ReadonlyMap<string, PayloadContract> = new Map([
  ["mechanics/schema-def/v0", { kind: "SchemaDef", fields: { kind: "string", name: "string", schema: "object" }, nested: schemaDefNested }],
  ["mechanics/error-def/v0", { kind: "ErrorDef", fields: { kind: "string", name: "string", schema: "object" }, nested: schemaDefNested }],
  ["mechanics/class-def/v0", { kind: "ClassDef", fields: { kind: "string", name: "string", schema: "object" }, nested: schemaDefNested }],
  ["mechanics/service-def/v0", { kind: "ServiceDef", fields: { kind: "string", name: "string", methods: "array" }, nested: Schema.Struct({ methods: Schema.Array(methodNode) }) }],
  ["mechanics/function-def/v0", { kind: "FunctionDef", fields: { kind: "string", name: "string", params: "array", returns: "object", body: "object" }, nested: Schema.Struct({ params: Schema.Array(paramNode), returns: typeNode, body: valueNode }) }],
  ["mechanics/value-def/v0", { kind: "ValueDef", fields: { kind: "string", name: "string", type: "object", value: "object" }, nested: Schema.Struct({ type: typeNode, value: valueNode }) }],
  ["mechanics/layer-def/v0", { kind: "LayerDef", fields: { kind: "string", name: "string", implementation: "object" }, nested: Schema.Struct({ signature: Schema.optional(Schema.Struct({ provides: strArray, errors: strArray, requirements: strArray })), implementation: layerImplementation }) }],
  ["mechanics/effect-def/v0", { kind: "EffectDef", fields: { kind: "string", name: "string", params: "array", effect: "object", body: "object" }, nested: Schema.Struct({ params: Schema.Array(paramNode), effect: effectTypeNode, body: bodyNode }) }],
]);

const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1();

function validatePayloadContract(
  declaration: PackageableDeclaration,
  index: number,
): readonly Diagnostic[] {
  const contractName = declaration.payloadContract;
  if (!contractName) return [];
  const contract = payloadContracts.get(contractName);
  if (!contract) return [];

  const payload = jsonRecord(declaration.payload);
  if (!payload) return [declarationDiagnostic("artifact/payload-not-object", index, declaration)];

  const diagnostics: Diagnostic[] = [];
  for (const [field, expected] of Object.entries(contract.fields)) {
    if (!(field in payload)) {
      diagnostics.push(declarationDiagnostic("artifact/payload-contract-missing-field", index, declaration, { contract: contractName, field }));
      continue;
    }
    const value = payload[field];
    if (value === undefined) continue;
    const got = jsonKind(value);
    if (got !== expected) {
      diagnostics.push(declarationDiagnostic("artifact/payload-contract-field-kind", index, declaration, { contract: contractName, field, expected, got }));
    }
    if (field === "kind" && value !== contract.kind) {
      diagnostics.push(declarationDiagnostic("artifact/payload-contract-field-literal", index, declaration, { contract: contractName, field, expected: contract.kind, got: value }));
    }
  }

  const result = Schema.decodeUnknownResult(contract.nested)(payload, { errors: "all" });
  if (Result.isFailure(result)) {
    for (const issue of formatIssues(result.failure.issue).issues) {
      const segments = issue.path ?? [];
      const path = "$.payload" + segments.map((seg) =>
        typeof seg === "number" ? `[${seg}]` : `.${typeof seg === "object" ? String(seg.key) : String(seg)}`,
      ).join("");
      diagnostics.push(
        declarationDiagnostic("artifact/payload-contract-nested-field", index, declaration, {
          contract: contractName,
          path,
          expected: issue.message,
          got: jsonKind(valueAtPath(payload, segments)),
        }),
      );
    }
  }

  return diagnostics;
}

function validateMechanicsPayloadShape(
  declaration: PackageableDeclaration,
  index: number,
): readonly Diagnostic[] {
  if (declaration.payloadContract?.startsWith("mechanics/")) return [];
  const payload = jsonRecord(declaration.payload);
  if (!payload) return [];

  switch (payload["kind"]) {
    case "SchemaDef":
      return jsonRecord(payload["schema"]) ? [] : [declarationDiagnostic("artifact/schema-payload-invalid", index, declaration, { field: "schema" })];
    case "ErrorDef":
      return jsonRecord(payload["schema"]) ? [] : [declarationDiagnostic("artifact/error-payload-invalid", index, declaration, { field: "schema" })];
    case "ServiceDef":
      return Array.isArray(payload["methods"]) ? [] : [declarationDiagnostic("artifact/service-payload-invalid", index, declaration, { field: "methods" })];
    case "EffectDef": {
      const diagnostics: Diagnostic[] = [];
      if (!Array.isArray(payload["params"])) diagnostics.push(declarationDiagnostic("artifact/effect-payload-invalid", index, declaration, { field: "params" }));
      if (!jsonRecord(payload["effect"])) diagnostics.push(declarationDiagnostic("artifact/effect-payload-invalid", index, declaration, { field: "effect" }));
      if (!jsonRecord(payload["body"])) diagnostics.push(declarationDiagnostic("artifact/effect-payload-invalid", index, declaration, { field: "body" }));
      return diagnostics;
    }
    default:
      return [];
  }
}

function declarationDiagnostic(
  code: string,
  index: number,
  declaration: PackageableDeclaration,
  details?: Record<string, unknown>,
): Diagnostic {
  return {
    code,
    severity: "error",
    phase: "emit",
    message: `Declaration ${index} cannot be packaged: ${code.replace("artifact/", "")}`,
    ...(declaration.span ? { span: declaration.span } : {}),
    ...(details ? { details } : {}),
  };
}

function valueAtPath(root: unknown, segments: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>): JsonValue | undefined {
  let current: unknown = root;
  for (const segment of segments) {
    if (current == null || typeof current !== "object") return undefined;
    const key = typeof segment === "object" ? segment.key : segment;
    current = (current as Record<PropertyKey, unknown>)[key];
  }
  return current as JsonValue | undefined;
}

function jsonRecord(value: JsonValue | undefined): Record<string, JsonValue> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, JsonValue>)
    : undefined;
}

function jsonKind(
  value: JsonValue | undefined,
): PayloadFieldKind | "boolean" | "null" | "number" | "undefined" {
  if (Array.isArray(value)) return "array";
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (typeof value === "object") return "object";
  if (typeof value === "string") return "string";
  if (typeof value === "number") return "number";
  return "boolean";
}
