/** Shared identifier, case, and primitive Effect Schema helpers for descriptor codegen. */

const PRIMITIVE_EFFECT_SCHEMAS: Readonly<Record<string, string>> = {
  String: "Schema.String",
  Str: "Schema.String",
  Symbol: "Schema.String",
  Keyword: "Schema.String",
  DateTime: "Schema.String",
  Duration: "Schema.String",
  Bytes: "Schema.String",
  string: "Schema.String",
  Int: "Schema.Int",
  integer: "Schema.Int",
  Float: "Schema.Number",
  Number: "Schema.Number",
  Num: "Schema.Number",
  number: "Schema.Number",
  Bool: "Schema.Boolean",
  Boolean: "Schema.Boolean",
  boolean: "Schema.Boolean",
  Null: "Schema.Null",
  Nil: "Schema.Null",
  Unit: "Schema.Null",
  null: "Schema.Null",
  Never: "Schema.Never",
};

export function toPascalCase(value: string): string {
  return value
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
}

export function toCamelCase(value: string): string {
  return value.replace(/-([a-z])/g, (_: string, c: string) => c.toUpperCase());
}

export function schemaName(name: string): string {
  return `${toPascalCase(name)}Schema`;
}

export function safeFieldName(name: string): string {
  return /^[$A-Z_][0-9A-Z_$]*$/i.test(name) ? name : JSON.stringify(name);
}

export function primitiveEffectSchema(typeName: string): string | undefined {
  return PRIMITIVE_EFFECT_SCHEMAS[typeName];
}
