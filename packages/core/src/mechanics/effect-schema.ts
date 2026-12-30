import type { JsonValue, PackageableDeclaration } from "../artifact/artifact.js";
import type { CheckedEffectProgram } from "./checked-contract.js";
import { propertyName, typeName } from "./naming.js";
import { arrayItems, isRecord } from "./types.js";

export interface MechanicsEffectSchemaModule {
  readonly code: string;
  readonly schemaNames: readonly string[];
}

/** Canonical mechanics schema node kinds shared by Effect Schema emission and the in-process interpreter. */
export const MECHANICS_SCHEMA_KINDS = [
  "Primitive",
  "Struct",
  "Array",
  "Option",
  "Optional",
  "Map",
  "Ref",
  "Var",
  "Brand",
  "Literal",
  "Tuple",
  "Union",
  "Intersect",
  "TaggedUnion",
  "Annotated",
] as const;

export type MechanicsSchemaKind = (typeof MECHANICS_SCHEMA_KINDS)[number];

const MECHANICS_SCHEMA_KIND_SET: ReadonlySet<string> = new Set(MECHANICS_SCHEMA_KINDS);

export function isMechanicsSchemaKind(value: unknown): value is MechanicsSchemaKind {
  return typeof value === "string" && MECHANICS_SCHEMA_KIND_SET.has(value);
}

/** Canonical mechanics primitive schema names shared by Effect Schema emission and the in-process interpreter. */
export const MECHANICS_SCHEMA_PRIMITIVES = [
  "String",
  "Int",
  "Float",
  "Bool",
  "Unit",
  "Null",
  "Json",
  "Bytes",
  "DateTime",
  "Unknown",
] as const;

export type MechanicsSchemaPrimitive = (typeof MECHANICS_SCHEMA_PRIMITIVES)[number];

const MECHANICS_SCHEMA_PRIMITIVE_SET: ReadonlySet<string> = new Set(MECHANICS_SCHEMA_PRIMITIVES);

export function isMechanicsSchemaPrimitive(value: unknown): value is MechanicsSchemaPrimitive {
  return typeof value === "string" && MECHANICS_SCHEMA_PRIMITIVE_SET.has(value);
}

interface SchemaDefPayload {
  readonly kind: "SchemaDef";
  readonly name: string;
  readonly schema: JsonValue;
}

/** How schema declarations are named in the emitting module. */
export interface SchemaNaming {
  /** The runtime schema constant for a declared or hoisted schema. */
  readonly schemaConst: (name: string) => string;
  readonly nonEmptyLists?: "tuple" | "array";
  /** True when a Map key schema denotes a finite set of literal keys (eligible for `Schema.optionalKey`). */
  readonly isFiniteKey?: (key: JsonValue) => boolean;
}

/** True when a mechanics key schema resolves to a finite set of literal keys (never String or Brand over String). */
export function isFiniteMapKey(
  key: JsonValue | undefined,
  definitions: ReadonlyMap<string, JsonValue>,
  seen: ReadonlySet<string> = new Set(),
): boolean {
  if (!isRecord(key)) return false;
  switch (key["kind"]) {
    case "Literal":
      return true;
    case "Union": {
      const variants = arrayItems(key["variants"]);
      return variants.length > 0 && variants.every((v) => isFiniteMapKey(v, definitions, seen));
    }
    case "Annotated":
      return isFiniteMapKey(key["schema"], definitions, seen);
    case "Ref": {
      const name = typeof key["name"] === "string" ? key["name"] : undefined;
      if (!name || seen.has(name)) return false;
      const target = definitions.get(name);
      return target !== undefined ? isFiniteMapKey(target, definitions, new Set([...seen, name])) : false;
    }
    default:
      return false;
  }
}

export function generateCheckedEffectSchemaModule(
  program: CheckedEffectProgram,
): MechanicsEffectSchemaModule {
  return generateMechanicsEffectSchemaModule(program.declarations);
}

export function generateMechanicsEffectSchemaModule(
  declarations: readonly PackageableDeclaration[],
): MechanicsEffectSchemaModule {
  return renderEffectSchemaModule(declarations, [], new Map());
}

/** Internal printer. Host-bound declarations are leaves in the generated dependency graph. */
export function renderEffectSchemaModule(
  declarations: readonly PackageableDeclaration[],
  imports: readonly string[],
  bindings: ReadonlyMap<string, { readonly expression: string }>,
  nonEmptyLists: "tuple" | "array" = "tuple",
  codecAliases = false,
): MechanicsEffectSchemaModule {
  const schemas = declarations
    .map((declaration) => schemaPayload(declaration.payload))
    .filter((payload): payload is SchemaDefPayload => payload !== undefined);
  const naming: SchemaNaming = { schemaConst: (name) => `${typeName(name)}Schema` };
  const declared = new Set(schemas.map((schema) => schema.name));
  const brands = inlineBrands(schemas.map((schema) => schema.schema)).filter((brand) => !declared.has(brand.name));
  const nodes = [
    ...brands.map((brand) => ({ name: brand.name, schema: brand.schema as JsonValue })),
    ...schemas,
  ];
  // Binding a codec cuts its outgoing dependencies, but the declared key space
  // still determines whether maps over that type are partial.
  const ordered = orderSchemaDeclarations(nodes.map(s => bindings.has(s.name) ? { name: s.name, schema: null } : s));
  const definitions = new Map(nodes.map((payload) => [payload.name, payload.schema]));
  const isFiniteKey = (key: JsonValue) => isFiniteMapKey(key, definitions);
  const recursive = recursiveSchemaNames(ordered);
  const lines = ['import { Schema } from "effect";', ...imports, ""];

  for (const payload of ordered) {
    const constName = naming.schemaConst(payload.name);
    const references: SchemaNaming = {
      schemaConst: name => recursive.has(name)
        ? `Schema.suspend((): Schema.Codec<${typeName(name)}> => ${naming.schemaConst(name)})`
        : naming.schemaConst(name),
      isFiniteKey,
      nonEmptyLists,
    };
    if (recursive.has(payload.name)) {
      lines.push(`export type ${typeName(payload.name)} = ${schemaTypeTs(payload.schema, references)};`);
      lines.push(`export const ${constName}: Schema.Codec<${typeName(payload.name)}> = ${schemaExpressionTs(payload.schema, references, true)};`);
    } else {
      const expression = bindings.get(payload.name)?.expression ?? schemaExpressionTs(payload.schema, references, true);
      lines.push(`export const ${constName} = ${expression};`);
      lines.push(`export type ${typeName(payload.name)} = typeof ${constName}.Type;`);
    }
    if (codecAliases) lines.push(`export const ${typeName(payload.name)} = ${constName};`);
    lines.push("");
  }

  return {
    code: lines.join("\n").trimEnd() + "\n",
    schemaNames: ordered.map((payload) => naming.schemaConst(payload.name)),
  };
}

function schemaPayload(payload: PackageableDeclaration["payload"]): SchemaDefPayload | undefined {
  if (!isRecord(payload) || payload["kind"] !== "SchemaDef") return undefined;
  const name = payload["name"];
  if (typeof name !== "string" || payload["schema"] === undefined) return undefined;
  return { kind: "SchemaDef", name, schema: payload["schema"] };
}

/** Only a finite set of keys needs partial properties. Open maps already allow missing keys. */
function optionalMapValue(key: JsonValue | undefined, naming: Pick<SchemaNaming, "isFiniteKey">): boolean {
  return key !== undefined && (naming.isFiniteKey
    ? naming.isFiniteKey(key)
    : isRecord(key) && ["Literal", "Union"].includes(String(key["kind"])));
}

/**
 * Renders a mechanics schema node as an Effect 4 `Schema` expression.
 * `top` is true for the root of a declaration, where an inline brand is the
 * declaration itself rather than a reference to a hoisted brand.
 */
export function schemaExpressionTs(schema: JsonValue | undefined, naming: SchemaNaming, top = false): string {
  if (!isRecord(schema)) return "Schema.Unknown";
  const kind = schema["kind"];
  if (!isMechanicsSchemaKind(kind)) return "Schema.Unknown";
  switch (kind) {
    case "Primitive":
      return primitiveSchema(schema["name"]);
    case "Struct":
      return structSchema(schema["fields"], naming);
    case "Array":
      return `Schema.Array(${schemaExpressionTs(schema["item"], naming)})`;
    case "Option":
      return `Schema.Option(${schemaExpressionTs(schema["item"], naming)})`;
    case "Optional":
      return `Schema.optionalKey(${schemaExpressionTs(schema["item"], naming)})`;
    case "Map": {
      const key = schema["key"];
      const value = schemaExpressionTs(schema["value"], naming);
      const finite = optionalMapValue(key, naming);
      return `Schema.Record(${key ? schemaExpressionTs(key, naming) : "Schema.String"}, ${finite ? `Schema.optionalKey(${value})` : value})`;
    }
    case "Ref": {
      if (typeof schema["name"] !== "string") return "Schema.Unknown";
      if (/^[a-z]/.test(schema["name"]) && !schema["name"].includes("__forma_")) return "Schema.Unknown";
      return naming.schemaConst(schema["name"]);
    }
    case "Var":
      return "Schema.Unknown";
    case "Brand":
      if (!top && typeof schema["name"] === "string") return naming.schemaConst(schema["name"]);
      return `${schemaExpressionTs(schema["schema"], naming)}.pipe(Schema.brand(${JSON.stringify(String(schema["name"] ?? "Brand"))}))`;
    case "Literal":
      return literalSchema(schema["values"]);
    case "Tuple":
      return `Schema.Tuple([${arrayItems(schema["items"]).map((item) => schemaExpressionTs(item, naming)).join(", ")}])`;
    case "Union":
      return `Schema.Union([${arrayItems(schema["variants"]).map((variant) => schemaExpressionTs(variant, naming)).join(", ")}])`;
    case "Intersect":
      return intersectSchema(schema["members"], naming);
    case "TaggedUnion":
      return taggedUnionSchema(schema, naming);
    case "Annotated":
      return annotatedSchema(schema, naming, top);
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

function structSchema(fields: JsonValue | undefined, naming: SchemaNaming): string {
  return `Schema.Struct(${structFieldsTs(fields, naming)})`;
}

function intersectSchema(members: JsonValue | undefined, naming: SchemaNaming): string {
  const entries: { readonly kind: "spread"; readonly text: string }[] | { readonly kind: "field"; readonly key: string; readonly text: string }[] = [];
  const items: ({ readonly kind: "spread"; readonly text: string } | { readonly kind: "field"; readonly key: string; readonly text: string })[] = entries;
  const fieldIndex = new Map<string, number>();
  const collect = (node: JsonValue | undefined): void => {
    if (!isRecord(node)) return;
    if (node["kind"] === "Intersect") {
      for (const m of arrayItems(node["members"])) collect(m);
      return;
    }
    if (node["kind"] === "Struct") {
      for (const field of arrayItems(node["fields"])) {
        if (isRecord(field) && typeof field["name"] === "string") {
          const prop = propertyName(field["name"]);
          const text = `${prop}: ${schemaExpressionTs(field["schema"], naming)}`;
          const prev = fieldIndex.get(field["name"]);
          if (prev !== undefined) items[prev] = { kind: "field", key: field["name"], text };
          else {
            fieldIndex.set(field["name"], items.length);
            items.push({ kind: "field", key: field["name"], text });
          }
        }
      }
      return;
    }
    if (node["kind"] === "Annotated" && isRecord(node["schema"])) {
      collect(node["schema"]);
      return;
    }
    items.push({ kind: "spread", text: `...${schemaExpressionTs(node, naming)}.fields` });
  };
  for (const m of arrayItems(members)) collect(m);
  return items.length === 0 ? "Schema.Struct({})" : `Schema.Struct({ ${items.map((item) => item.text).join(", ")} })`;
}

/** Renders a Struct node's fields as the `Schema.Struct.Fields` object literal. */
export function structFieldsTs(fields: JsonValue | undefined, naming: SchemaNaming): string {
  const entries = arrayItems(fields).flatMap((field) => {
    if (!isRecord(field) || typeof field["name"] !== "string") return [];
    return [`${propertyName(field["name"])}: ${schemaExpressionTs(field["schema"], naming)}`];
  });
  return entries.length === 0 ? "{}" : `{ ${entries.join(", ")} }`;
}

function taggedUnionSchema(schema: Readonly<Record<string, JsonValue>>, naming: SchemaNaming): string {
  const discriminator = typeof schema["discriminator"] === "string" ? schema["discriminator"] : "tag";
  const variants = arrayItems(schema["variants"]).flatMap((variant) => {
    if (!isRecord(variant) || typeof variant["tag"] !== "string") return [];
    const tag = `${propertyName(discriminator)}: Schema.Literal(${JSON.stringify(variant["tag"])})`;
    const body = variant["schema"];
    if (isRecord(body) && body["kind"] === "Struct") {
      const fields = arrayItems(body["fields"]).flatMap((field) =>
        isRecord(field) && typeof field["name"] === "string" && field["name"] !== discriminator
          ? [`${propertyName(field["name"])}: ${schemaExpressionTs(field["schema"], naming)}`]
          : [],
      );
      return [`Schema.Struct({ ${[tag, ...fields].join(", ")} })`];
    }
    return [`Schema.Struct({ ${tag}, ...${schemaExpressionTs(body, naming)}.fields })`];
  });
  if (variants.length === 0) return "Schema.Never";
  return variants.length === 1 ? variants[0]! : `Schema.Union([${variants.join(", ")}])`;
}

function annotatedSchema(schema: Readonly<Record<string, JsonValue>>, naming: SchemaNaming, top: boolean): string {
  const metadata = isRecord(schema["metadata"]) ? schema["metadata"] : {};
  const inner = schema["schema"];
  const base = naming.nonEmptyLists !== "array" && isRecord(inner) && inner["kind"] === "Array" && Number(metadata["min-length"] ?? 0) >= 1
    ? `Schema.NonEmptyArray(${schemaExpressionTs(inner["item"], naming)})`
    : schemaExpressionTs(inner, naming, top);
  return applySchemaMetadata(base, metadata);
}

/** Shared by checked schema declarations and standalone type-to-schema output. */
export function applySchemaMetadata(base: string, metadata: Readonly<Record<string, JsonValue>>): string {
  const annotations: string[] = [];
  let checked = base;
  for (const [key, value] of Object.entries(metadata)) {
    if (key === "doc" || key === "description") annotations.push(`description: ${JSON.stringify(String(value))}`);
    if (key === "title") annotations.push(`title: ${JSON.stringify(String(value))}`);
    if (key === "identifier") annotations.push(`identifier: ${JSON.stringify(String(value))}`);
    if (key === "pattern") checked = `${checked}.check(Schema.isPattern(new RegExp(${JSON.stringify(String(value))}, "u")))`;
    if (key === "finite" && value === true) checked = `${checked}.check(Schema.isFinite())`;
    if (key === "unique" && value === true) checked = `${checked}.check(Schema.isUnique())`;
    if (key === "min-length") checked = `${checked}.check(Schema.isMinLength(${Number(value)}))`;
    if (key === "max-length") checked = `${checked}.check(Schema.isMaxLength(${Number(value)}))`;
    if (key === "min") checked = `${checked}.check(Schema.isGreaterThanOrEqualTo(${Number(value)}))`;
    if (key === "max") checked = `${checked}.check(Schema.isLessThanOrEqualTo(${Number(value)}))`;
    if (key === "gt") checked = `${checked}.check(Schema.isGreaterThan(${Number(value)}))`;
    if (key === "lt") checked = `${checked}.check(Schema.isLessThan(${Number(value)}))`;
  }
  return annotations.length === 0 ? checked : `${checked}.annotate({ ${annotations.join(", ")} })`;
}

/** A type-only view of the same mechanics nodes, also used to type recursive codecs. */
export function schemaTypeTs(
  schema: JsonValue | undefined,
  options: Pick<SchemaNaming, "nonEmptyLists" | "isFiniteKey"> = {},
): string {
  const render = (node: JsonValue | undefined) => schemaTypeTs(node, options);
  if (!isRecord(schema)) return "unknown";
  const kind = schema["kind"];
  if (!isMechanicsSchemaKind(kind)) return "unknown";
  switch (kind) {
    case "Primitive": {
      const primName = schema["name"];
      if (!isMechanicsSchemaPrimitive(primName)) return "unknown";
      switch (primName) {
        case "String": return "string";
        case "Int": case "Float": return "number";
        case "Bool": return "boolean";
        case "Unit": return "void";
        case "Null": return "null";
        case "Bytes": return "Uint8Array";
        case "DateTime": return "Date";
        case "Json": return 'import("effect").Schema.Json';
        case "Unknown": return "unknown";
        default: {
          const _exhaustive: never = primName;
          return _exhaustive;
        }
      }
    }
    case "Ref": {
      const refName = String(schema["name"]);
      if (/^[a-z]/.test(refName) && !refName.includes("__forma_")) return "unknown";
      const refArgs = arrayItems(schema["args"]);
      const base = typeName(refName);
      return refArgs.length > 0 ? `${base}<${refArgs.map(render).join(", ")}>` : base;
    }
    case "Var":
      return "unknown";
    case "Brand": return `(${render(schema["schema"])} & import("effect").Brand.Brand<${JSON.stringify(schema["name"])}>)`;
    case "Array": return `ReadonlyArray<${render(schema["item"])}>`;
    case "Option": return `import("effect").Option.Option<${render(schema["item"])}>`;
    case "Optional": return render(schema["item"]);
    case "Struct": return `{ ${arrayItems(schema["fields"]).filter(isRecord).map(field => {
      let value = field["schema"];
      while (isRecord(value) && value["kind"] === "Annotated") value = value["schema"];
      const optional = isRecord(value) && value["kind"] === "Optional";
      return `readonly ${propertyName(String(field["name"]))}${optional ? "?" : ""}: ${render(isRecord(value) && optional ? value["item"] : field["schema"])}`;
    }).join("; ")} }`;
    case "Literal": return arrayItems(schema["values"]).map(v => JSON.stringify(v)).join(" | ") || "never";
    case "Tuple": return `readonly [${arrayItems(schema["items"]).map(render).join(", ")}]`;
    case "Union": return `(${arrayItems(schema["variants"]).map(render).join(" | ") || "never"})`;
    case "Intersect": return `(${arrayItems(schema["members"]).map(render).join(" & ") || "unknown"})`;
    case "TaggedUnion": return `(${arrayItems(schema["variants"]).filter(isRecord).map(variant =>
      `({ readonly ${propertyName(String(schema["discriminator"] ?? "tag"))}: ${JSON.stringify(variant["tag"])} } & ${render(variant["schema"])})`).join(" | ") || "never"})`;
    case "Map": return schema["key"]
      ? `{ readonly [key in ${render(schema["key"])}]${optionalMapValue(schema["key"], options) ? "?" : ""}: ${render(schema["value"])} }`
      : `Readonly<Record<string, ${render(schema["value"])}>>`;
    case "Annotated": {
      const inner = schema["schema"], metadata = schema["metadata"];
      return options.nonEmptyLists !== "array" && isRecord(inner) && inner["kind"] === "Array" && isRecord(metadata) && Number(metadata["min-length"] ?? 0) >= 1
        ? `readonly [${render(inner["item"])}, ...(${render(inner["item"])})[]]`
        : render(inner);
    }
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

function primitiveSchema(rawName: JsonValue | undefined): string {
  if (!isMechanicsSchemaPrimitive(rawName)) return "Schema.Unknown";
  const name = rawName;
  switch (name) {
    case "String":
      return "Schema.String";
    case "Int":
      return "Schema.Int";
    case "Float":
      return "Schema.Number";
    case "Bool":
      return "Schema.Boolean";
    case "Unit":
      return "Schema.Void";
    case "Null":
      return "Schema.Null";
    case "Json":
      return "Schema.Json";
    case "Bytes":
      return "Schema.Uint8Array";
    case "DateTime":
      return "Schema.Date";
    case "Unknown":
      return "Schema.Unknown";
    default: {
      const _exhaustive: never = name;
      return _exhaustive;
    }
  }
}

function literalSchema(values: JsonValue | undefined): string {
  const literals = arrayItems(values).map((value) => JSON.stringify(value));
  if (literals.length === 0) return "Schema.Never";
  return literals.length === 1 ? `Schema.Literal(${literals[0]})` : `Schema.Literals([${literals.join(", ")}])`;
}

export interface InlineBrand {
  readonly name: string;
  readonly schema: JsonValue;
}

/** Brands written inline in a field become their own named schema. */
export function inlineBrands(schemas: readonly JsonValue[]): readonly InlineBrand[] {
  const brands = new Map<string, InlineBrand>();
  const visit = (node: JsonValue | undefined, top: boolean): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item, false);
      return;
    }
    if (!isRecord(node)) return;
    if (node["kind"] === "Brand" && typeof node["name"] === "string" && !top && !brands.has(node["name"])) {
      brands.set(node["name"], { name: node["name"], schema: { ...node } });
    }
    for (const [key, value] of Object.entries(node)) {
      if (key !== "span") visit(value, false);
    }
  };
  for (const schema of schemas) visit(schema, true);
  return [...brands.values()];
}

/**
 * Orders declarations so every schema constant is defined before it is
 * referenced, keeping source order otherwise.
 */
export function orderSchemaDeclarations<T extends { readonly name: string; readonly schema: JsonValue }>(
  declarations: readonly T[],
): readonly T[] {
  const byName = new Map(declarations.map((declaration) => [declaration.name, declaration]));
  const ordered: T[] = [];
  const state = new Map<string, "visiting" | "done">();
  const visit = (declaration: T): void => {
    const current = state.get(declaration.name);
    if (current) return;
    state.set(declaration.name, "visiting");
    for (const reference of schemaReferences(declaration.schema)) {
      const target = byName.get(reference);
      if (target && target !== declaration) visit(target);
    }
    state.set(declaration.name, "done");
    ordered.push(declaration);
  };
  for (const declaration of declarations) visit(declaration);
  return ordered;
}

/**
 * Declarations that refer back to themselves, directly or through other
 * declarations. Their constants must reach each other through Schema.suspend.
 */
export function recursiveSchemaNames(
  declarations: readonly { readonly name: string; readonly schema: JsonValue | undefined }[],
): ReadonlySet<string> {
  const references = new Map(declarations.map((declaration) => [declaration.name, schemaReferences(declaration.schema)]));
  const recursive = new Set<string>();
  for (const { name } of declarations) {
    const seen = new Set<string>();
    const pending = [...(references.get(name) ?? [])];
    while (pending.length > 0) {
      const next = pending.pop()!;
      if (next === name) {
        recursive.add(name);
        break;
      }
      if (seen.has(next)) continue;
      seen.add(next);
      pending.push(...(references.get(next) ?? []));
    }
  }
  return recursive;
}

/** Names a schema node refers to (schema references and inline brands). */
export function schemaReferences(node: JsonValue | undefined, top = true): readonly string[] {
  if (Array.isArray(node)) return node.flatMap((item) => schemaReferences(item, false));
  if (!isRecord(node)) return [];
  const names: string[] = [];
  if (node["kind"] === "Ref" && typeof node["name"] === "string") names.push(node["name"]);
  if (node["kind"] === "Brand" && typeof node["name"] === "string" && !top) names.push(node["name"]);
  for (const [key, value] of Object.entries(node)) {
    if (key !== "span" && key !== "returnType") names.push(...schemaReferences(value, false));
  }
  return names;
}
