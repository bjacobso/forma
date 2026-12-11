import { parse, toSExprMany } from "../reader/parser.js";
import type { SExpr, SMap } from "../reader/types.js";
import { headSym } from "../reader/types.js";

export interface TypeSchemaSource {
  readonly id?: string;
  readonly source: string;
}

export interface GenerateTypeSchemasOptions {
  readonly source?: string;
  readonly sources?: readonly TypeSchemaSource[];
  readonly include?: readonly string[];
  readonly imports?: readonly string[];
  readonly typeOverrides?: Readonly<Record<string, string>>;
  readonly exportTypes?: boolean;
  readonly unknownSchema?: string;
}

export interface GeneratedTypeSchemasModule {
  readonly code: string;
  readonly schemaNames: readonly string[];
  readonly typeNames: readonly string[];
}

const DEFAULT_UNKNOWN_SCHEMA = "Schema.Unknown";

const METADATA_KEYS = new Set([
  ":indexed",
  ":doc",
  ":description",
  ":default",
  ":pattern",
  ":min",
  ":max",
  ":gt",
  ":lt",
  ":min-length",
  ":max-length",
  ":finite",
  ":unique",
  ":format",
  ":title",
  ":identifier",
]);

const RESERVED_CONSTRUCTORS = new Set([
  "Option",
  "Optional",
  "Nullable",
  "List",
  "Vector",
  "Array",
  "Map",
  "Record",
  "Union",
  "Enum",
  "Brand",
  "Id",
  "Tagged",
  "Variant",
]);

interface GenericTypeDef {
  readonly params: readonly string[];
  readonly body: SExpr;
}

interface EmitContext {
  readonly activeNames: ReadonlySet<string>;
  readonly generics: ReadonlyMap<string, GenericTypeDef>;
  readonly overrides: Readonly<Record<string, string>>;
  readonly unknownSchema: string;
  readonly recursiveScc: ReadonlySet<string>;
  readonly exportTypes: boolean;
}

/**
 * Compile Forma `(type Name ...)` declarations directly into an Effect v4
 * `Schema` TypeScript module (`import { Schema } from "effect"`).
 */
export function generateTypeSchemas(
  options: GenerateTypeSchemasOptions,
): GeneratedTypeSchemasModule {
  const inputSources: TypeSchemaSource[] = [];
  if (options.source !== undefined) {
    inputSources.push({ id: "<source>", source: options.source });
  }
  if (options.sources !== undefined) {
    inputSources.push(...options.sources);
  }

  const declarations = new Map<string, SExpr>();
  const generics = new Map<string, GenericTypeDef>();

  for (const entry of inputSources) {
    const { redTree, errors } = parse(entry.source);
    if (errors.length > 0) {
      const first = errors[0]!;
      const loc = first.loc ? `:${first.loc.line}:${first.loc.col}` : "";
      throw new Error(
        `Failed to parse Forma source ${entry.id ?? "<source>"}${loc}: ${first.message}`,
      );
    }
    const exprs = toSExprMany(redTree, entry.id);
    collectTypeDeclarations(exprs, declarations, generics);
  }

  const overrides = options.typeOverrides ?? {};
  const unknownSchema = options.unknownSchema ?? DEFAULT_UNKNOWN_SCHEMA;
  const exportTypes = options.exportTypes ?? true;

  // Determine which declared types should be emitted.
  const activeNames = computeActiveTypes(declarations, generics, overrides, options.include);

  // Build dependency graph restricted to activeNames.
  const deps = new Map<string, Set<string>>();
  for (const name of activeNames) {
    const body = declarations.get(name)!;
    const refs = new Set<string>();
    collectTypeRefs(body, activeNames, generics, overrides, refs, new Set());
    deps.set(name, refs);
  }

  // Deterministic SCC + topological ordering (dependencies before dependents).
  const orderedSccs = deterministicTopoSccs(activeNames, deps);

  const lines: string[] = ['import { Schema } from "effect";'];
  for (const statement of options.imports ?? []) {
    lines.push(statement);
  }
  lines.push("");

  const schemaNames: string[] = [];
  const typeNames: string[] = [];

  for (const scc of orderedSccs) {
    const isRecursive =
      scc.length > 1 || (scc.length === 1 && (deps.get(scc[0]!)?.has(scc[0]!) ?? false));
    const recursiveScc = isRecursive ? new Set(scc) : new Set<string>();

    const ctx: EmitContext = {
      activeNames,
      generics,
      overrides,
      unknownSchema,
      recursiveScc,
      exportTypes,
    };

    if (isRecursive) {
      // Emit explicit TS interface/type declarations for every member of the recursive SCC first.
      for (const name of scc) {
        const body = declarations.get(name)!;
        const tsName = toTypeName(name);
        lines.push(...emitExplicitTsDeclaration(tsName, body, ctx, exportTypes), "");
      }
      // Emit schemas with Schema.Codec<Name> annotation and Schema.suspend for intra-SCC refs.
      for (const name of scc) {
        const body = declarations.get(name)!;
        const tsName = toTypeName(name);
        const sName = toSchemaName(name);
        schemaNames.push(sName);
        if (exportTypes) {
          typeNames.push(tsName);
        }
        const schemaExpr = emitSchemaExpr(body, ctx, 0);
        lines.push(`export const ${sName}: Schema.Codec<${tsName}> = ${schemaExpr};`, "");
      }
    } else {
      const name = scc[0]!;
      const body = declarations.get(name)!;
      const tsName = toTypeName(name);
      const sName = toSchemaName(name);
      schemaNames.push(sName);
      const schemaExpr = emitSchemaExpr(body, ctx, 0);
      lines.push(`export const ${sName} = ${schemaExpr};`);
      if (exportTypes) {
        typeNames.push(tsName);
        lines.push(`export type ${tsName} = Schema.Schema.Type<typeof ${sName}>;`);
      }
      lines.push("");
    }
  }

  return {
    code: lines.join("\n").trimEnd() + "\n",
    schemaNames,
    typeNames,
  };
}

function collectTypeDeclarations(
  exprs: readonly SExpr[],
  declarations: Map<string, SExpr>,
  generics: Map<string, GenericTypeDef>,
): void {
  for (const expr of exprs) {
    if (expr._tag !== "List") continue;
    const head = headSym(expr);
    if (head !== "type" || expr.items.length < 3) continue;

    const header = expr.items[1]!;
    const body = expr.items[2]!;

    if (header._tag === "Sym" && !header.name.startsWith(":")) {
      declarations.set(header.name, body);
    } else if (
      header._tag === "List" &&
      header.items.length >= 2 &&
      header.items[0]?._tag === "Sym" &&
      !header.items[0].name.startsWith(":")
    ) {
      const genericName = header.items[0].name;
      const params: string[] = [];
      let valid = true;
      for (const item of header.items.slice(1)) {
        if (item._tag === "Sym" && !item.name.startsWith(":")) {
          params.push(item.name);
        } else {
          valid = false;
          break;
        }
      }
      if (valid) {
        generics.set(genericName, { params, body });
      }
    }
  }
}

function computeActiveTypes(
  declarations: ReadonlyMap<string, SExpr>,
  generics: ReadonlyMap<string, GenericTypeDef>,
  overrides: Readonly<Record<string, string>>,
  include?: readonly string[],
): Set<string> {
  const available = new Set<string>();
  for (const name of declarations.keys()) {
    if (overrides[name] === undefined) {
      available.add(name);
    }
  }

  if (!include) {
    return available;
  }

  const active = new Set<string>();
  const queue: string[] = [];
  for (const name of include) {
    if (available.has(name) && !active.has(name)) {
      active.add(name);
      queue.push(name);
    }
  }

  while (queue.length > 0) {
    const current = queue.shift()!;
    const body = declarations.get(current);
    if (!body) continue;
    const refs = new Set<string>();
    collectTypeRefs(body, available, generics, overrides, refs, new Set());
    for (const ref of refs) {
      if (!active.has(ref)) {
        active.add(ref);
        queue.push(ref);
      }
    }
  }

  return active;
}

function unwrapMetadata(expr: SExpr): SExpr {
  if (expr._tag !== "List" || expr.items.length < 3) return expr;
  const head = headSym(expr);
  if (head === "Tagged" || head === "Variant" || head === "Enum") return expr;

  // For (Record :field Type ...), keyword pairs are struct fields, not metadata.
  if (
    head === "Record" &&
    expr.items[1]?._tag === "Sym" &&
    expr.items[1].name.startsWith(":")
  ) {
    return expr;
  }

  const minimum =
    head === "Map" || head === "Record"
      ? 3
      : head === "List" ||
          head === "Vector" ||
          head === "Array" ||
          head === "Option" ||
          head === "Optional" ||
          head === "Nullable" ||
          head === "Brand" ||
          head === "Id"
        ? 2
        : 1;

  const at = expr.items.findIndex((item, index) => {
    if (index < minimum) return false;
    if (item._tag !== "Sym") return false;
    if (!METADATA_KEYS.has(item.name)) return false;
    // Must have an even number of trailing items (key-value pairs).
    return (expr.items.length - index) % 2 === 0;
  });

  if (at < 0) return expr;
  if (at === 1) return expr.items[0]!;
  return { _tag: "List", items: expr.items.slice(0, at), loc: expr.loc };
}

function substituteGeneric(expr: SExpr, bindings: ReadonlyMap<string, SExpr>): SExpr {
  switch (expr._tag) {
    case "Sym":
      return bindings.get(expr.name) ?? expr;
    case "Map":
      return {
        ...expr,
        pairs: expr.pairs.map(([k, v]) => [k, substituteGeneric(v, bindings)] as const),
      };
    case "List":
      return {
        ...expr,
        items: expr.items.map((item) => substituteGeneric(item, bindings)),
      };
    case "Vector":
      return {
        ...expr,
        items: expr.items.map((item) => substituteGeneric(item, bindings)),
      };
    default:
      return expr;
  }
}

function expandGeneric(
  expr: SExpr,
  generics: ReadonlyMap<string, GenericTypeDef>,
  expanding: ReadonlySet<string>,
): SExpr | undefined {
  if (expr._tag !== "List") return undefined;
  const head = headSym(expr);
  if (!head || RESERVED_CONSTRUCTORS.has(head) || expanding.has(head)) return undefined;
  const def = generics.get(head);
  if (!def) return undefined;
  const args = expr.items.slice(1);
  if (args.length !== def.params.length) return undefined;
  const bindings = new Map<string, SExpr>();
  for (let i = 0; i < def.params.length; i++) {
    bindings.set(def.params[i]!, args[i]!);
  }
  return substituteGeneric(def.body, bindings);
}

function collectTypeRefs(
  rawExpr: SExpr,
  known: ReadonlySet<string>,
  generics: ReadonlyMap<string, GenericTypeDef>,
  overrides: Readonly<Record<string, string>>,
  out: Set<string>,
  expanding: ReadonlySet<string>,
): void {
  const expr = unwrapMetadata(rawExpr);

  if (expr._tag === "Sym") {
    if (!expr.name.startsWith(":") && overrides[expr.name] === undefined && known.has(expr.name)) {
      out.add(expr.name);
    }
    return;
  }

  if (expr._tag === "Map") {
    for (const [k, v] of expr.pairs) {
      if (k._tag === "Sym" && k.name === "&") continue;
      collectTypeRefs(v, known, generics, overrides, out, expanding);
    }
    return;
  }

  if (expr._tag !== "List") return;

  const head = headSym(expr);
  if (!head) return;

  const expanded = expandGeneric(expr, generics, expanding);
  if (expanded) {
    const nextExpanding = new Set(expanding);
    nextExpanding.add(head);
    collectTypeRefs(expanded, known, generics, overrides, out, nextExpanding);
    return;
  }

  const args = expr.items.slice(1);

  if (head === "Record") {
    if (args.length === 1 && args[0]?._tag === "Map") {
      collectTypeRefs(args[0], known, generics, overrides, out, expanding);
      return;
    }
    if (
      args.length >= 2 &&
      args.length % 2 === 0 &&
      args[0]?._tag === "Sym" &&
      args[0].name.startsWith(":")
    ) {
      for (let i = 1; i < args.length; i += 2) {
        collectTypeRefs(args[i]!, known, generics, overrides, out, expanding);
      }
      return;
    }
  }

  if (head === "Tagged") {
    const arms =
      args[0]?._tag === "Sym" && args[0].name === ":tag" ? args.slice(2) : args;
    for (const arm of arms) {
      if (arm._tag === "List" && arm.items[1]) {
        collectTypeRefs(arm.items[1], known, generics, overrides, out, expanding);
      }
    }
    return;
  }

  if (head === "Variant") {
    for (const arm of args) {
      if (arm._tag === "Sym" && (arm.name === "&" || arm.name === ":*")) break;
      if (arm._tag === "List" && arm.items[1]) {
        collectTypeRefs(arm.items[1], known, generics, overrides, out, expanding);
      }
    }
    return;
  }

  for (const arg of args) {
    collectTypeRefs(arg, known, generics, overrides, out, expanding);
  }
}

/**
 * Deterministic Tarjan SCC + Kahn topological sort over the SCC condensation DAG.
 * Returns SCCs in dependency-first order (dependencies before dependents),
 * with lexicographical tie-breaking at every level.
 */
function deterministicTopoSccs(
  nodes: ReadonlySet<string>,
  deps: ReadonlyMap<string, ReadonlySet<string>>,
): readonly (readonly string[])[] {
  const sortedNodes = [...nodes].sort();
  let index = 0;
  const indices = new Map<string, number>();
  const lowlinks = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const rawSccs: string[][] = [];

  const strongConnect = (v: string): void => {
    indices.set(v, index);
    lowlinks.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);

    const neighbors = [...(deps.get(v) ?? [])].sort();
    for (const w of neighbors) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlinks.set(v, Math.min(lowlinks.get(v)!, lowlinks.get(w)!));
      } else if (onStack.has(w)) {
        lowlinks.set(v, Math.min(lowlinks.get(v)!, indices.get(w)!));
      }
    }

    if (lowlinks.get(v) === indices.get(v)) {
      const scc: string[] = [];
      while (true) {
        const w = stack.pop()!;
        onStack.delete(w);
        scc.push(w);
        if (w === v) break;
      }
      scc.sort();
      rawSccs.push(scc);
    }
  };

  for (const v of sortedNodes) {
    if (!indices.has(v)) {
      strongConnect(v);
    }
  }

  // Build condensation DAG: edge depScc -> dependentScc.
  const nodeToScc = new Map<string, number>();
  rawSccs.forEach((scc, sccIdx) => {
    for (const node of scc) {
      nodeToScc.set(node, sccIdx);
    }
  });

  const dependents = new Map<number, Set<number>>();
  const inDegree = new Map<number, number>();
  for (let i = 0; i < rawSccs.length; i++) {
    dependents.set(i, new Set());
    inDegree.set(i, 0);
  }

  for (let i = 0; i < rawSccs.length; i++) {
    const depSccs = new Set<number>();
    for (const node of rawSccs[i]!) {
      for (const dep of deps.get(node) ?? []) {
        const depIdx = nodeToScc.get(dep);
        if (depIdx !== undefined && depIdx !== i) {
          depSccs.add(depIdx);
        }
      }
    }
    inDegree.set(i, depSccs.size);
    for (const depIdx of depSccs) {
      dependents.get(depIdx)!.add(i);
    }
  }

  const ready: number[] = [];
  for (let i = 0; i < rawSccs.length; i++) {
    if (inDegree.get(i) === 0) {
      ready.push(i);
    }
  }
  const sortReady = () =>
    ready.sort((a, b) => rawSccs[a]![0]!.localeCompare(rawSccs[b]![0]!));
  sortReady();

  const ordered: string[][] = [];
  while (ready.length > 0) {
    const current = ready.shift()!;
    ordered.push(rawSccs[current]!);
    for (const next of dependents.get(current)!) {
      const nextDeg = inDegree.get(next)! - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) {
        ready.push(next);
        sortReady();
      }
    }
  }

  return ordered;
}

interface StructField {
  readonly name: string;
  readonly optional: boolean;
  readonly type: SExpr;
}

function extractStructFields(expr: SExpr): readonly StructField[] | undefined {
  if (expr._tag === "Map") {
    return extractMapFields(expr);
  }
  if (expr._tag === "List" && headSym(expr) === "Record") {
    const args = expr.items.slice(1);
    if (args.length === 1 && args[0]?._tag === "Map") {
      return extractMapFields(args[0]);
    }
    if (
      args.length >= 2 &&
      args.length % 2 === 0 &&
      args[0]?._tag === "Sym" &&
      args[0].name.startsWith(":")
    ) {
      const fields: StructField[] = [];
      for (let i = 0; i < args.length; i += 2) {
        const keyExpr = args[i]!;
        const valExpr = args[i + 1]!;
        const fieldName = extractFieldName(keyExpr);
        if (fieldName === undefined) continue;
        fields.push(makeStructField(fieldName, valExpr));
      }
      return fields;
    }
  }
  return undefined;
}

function extractMapFields(map: SMap): readonly StructField[] {
  const fields: StructField[] = [];
  for (const [keyExpr, valExpr] of map.pairs) {
    if (keyExpr._tag === "Sym" && keyExpr.name === "&") continue;
    const fieldName = extractFieldName(keyExpr);
    if (fieldName === undefined) continue;
    fields.push(makeStructField(fieldName, valExpr));
  }
  return fields;
}

function extractFieldName(expr: SExpr): string | undefined {
  if (expr._tag === "Sym") {
    return expr.name.startsWith(":") ? expr.name.slice(1) : expr.name;
  }
  if (expr._tag === "Str") {
    return expr.value;
  }
  return undefined;
}

function makeStructField(name: string, rawType: SExpr): StructField {
  const unwrapped = unwrapMetadata(rawType);
  if (
    unwrapped._tag === "List" &&
    (headSym(unwrapped) === "Option" || headSym(unwrapped) === "Optional") &&
    unwrapped.items.length === 2
  ) {
    return { name, optional: true, type: unwrapped.items[1]! };
  }
  return { name, optional: false, type: unwrapped };
}

function extractScalarLiteral(expr: SExpr): string | number | boolean | undefined {
  const unwrapped = unwrapMetadata(expr);
  switch (unwrapped._tag) {
    case "Str":
      return unwrapped.value;
    case "Num":
      return unwrapped.value;
    case "Bool":
      return unwrapped.value;
    case "Sym":
      if (unwrapped.name.startsWith(":") && unwrapped.name.length > 1) {
        return unwrapped.name.slice(1);
      }
      return undefined;
    default:
      return undefined;
  }
}

function emitSchemaExpr(
  rawExpr: SExpr,
  ctx: EmitContext,
  indent: number,
  expanding: ReadonlySet<string> = new Set(),
): string {
  const expr = unwrapMetadata(rawExpr);

  // Scalar literals
  const literal = extractScalarLiteral(expr);
  if (literal !== undefined) {
    return `Schema.Literal(${JSON.stringify(literal)})`;
  }

  // Structs ({ :field Type ... } or (Record :field Type ...))
  const structFields = extractStructFields(expr);
  if (structFields !== undefined) {
    return emitStructSchema(structFields, ctx, indent, expanding);
  }

  // Symbol references (primitives, overrides, declared types)
  if (expr._tag === "Sym") {
    return emitSymbolSchema(expr.name, ctx);
  }

  if (expr._tag !== "List") {
    return ctx.unknownSchema;
  }

  const head = headSym(expr);
  if (!head) return ctx.unknownSchema;

  // Generic alias application
  const expanded = expandGeneric(expr, ctx.generics, expanding);
  if (expanded) {
    const nextExpanding = new Set(expanding);
    nextExpanding.add(head);
    return emitSchemaExpr(expanded, ctx, indent, nextExpanding);
  }

  const args = expr.items.slice(1);

  switch (head) {
    case "Option":
    case "Optional":
    case "Nullable": {
      const inner = args[0] ? emitSchemaExpr(args[0], ctx, indent, expanding) : ctx.unknownSchema;
      return `Schema.NullOr(${inner})`;
    }

    case "List":
    case "Vector":
    case "Array": {
      const inner = args[0] ? emitSchemaExpr(args[0], ctx, indent, expanding) : ctx.unknownSchema;
      return `Schema.Array(${inner})`;
    }

    case "Map":
    case "Record": {
      const key = args[0] ? emitSchemaExpr(args[0], ctx, indent, expanding) : "Schema.String";
      const val = args[1] ? emitSchemaExpr(args[1], ctx, indent, expanding) : ctx.unknownSchema;
      return `Schema.Record(${key}, ${val})`;
    }

    case "Union":
    case "Enum": {
      return emitUnionSchema(args, ctx, indent, expanding);
    }

    case "Brand": {
      return args[0] ? emitSchemaExpr(args[0], ctx, indent, expanding) : ctx.unknownSchema;
    }

    case "Id": {
      return "Schema.String";
    }

    case "Tagged": {
      return emitTaggedSchema(args, ctx, indent, expanding);
    }

    case "Variant": {
      return emitVariantSchema(args, ctx, indent, expanding);
    }

    default:
      return ctx.unknownSchema;
  }
}

function emitSymbolSchema(name: string, ctx: EmitContext): string {
  const override = ctx.overrides[name];
  if (override !== undefined) return override;

  switch (name) {
    case "String":
    case "Str":
    case "Symbol":
    case "Keyword":
    case "DateTime":
    case "Duration":
    case "Bytes":
      return "Schema.String";
    case "Int":
      return "Schema.Int";
    case "Float":
    case "Number":
    case "Num":
      return "Schema.Number";
    case "Bool":
    case "Boolean":
      return "Schema.Boolean";
    case "Null":
    case "Nil":
    case "Unit":
      return "Schema.Null";
    case "Any":
      return "Schema.Any";
    case "Never":
      return "Schema.Never";
    case "Unknown":
    case "Json":
    case "Value":
    case "RuntimeExpr":
    case "Type":
    case "Syntax":
      return ctx.unknownSchema;
    default: {
      if (ctx.activeNames.has(name)) {
        const sName = toSchemaName(name);
        if (ctx.recursiveScc.has(name)) {
          const tsName = toTypeName(name);
          return `Schema.suspend((): Schema.Codec<${tsName}> => ${sName})`;
        }
        return sName;
      }
      return ctx.unknownSchema;
    }
  }
}

function emitStructSchema(
  fields: readonly StructField[],
  ctx: EmitContext,
  indent: number,
  expanding: ReadonlySet<string>,
): string {
  if (fields.length === 0) {
    return "Schema.Struct({})";
  }
  const pad = " ".repeat(indent);
  const innerPad = " ".repeat(indent + 2);
  const fieldLines = fields.map((field) => {
    const inner = emitSchemaExpr(field.type, ctx, indent + 2, expanding);
    const expr = field.optional ? `Schema.optionalKey(${inner})` : inner;
    return `${innerPad}${safeFieldName(field.name)}: ${expr},`;
  });
  return `Schema.Struct({\n${fieldLines.join("\n")}\n${pad}})`;
}

function emitUnionSchema(
  members: readonly SExpr[],
  ctx: EmitContext,
  indent: number,
  expanding: ReadonlySet<string>,
): string {
  if (members.length === 0) return "Schema.Never";

  const literals: (string | number | boolean)[] = [];
  let allLiterals = true;
  for (const member of members) {
    const lit = extractScalarLiteral(member);
    if (lit === undefined) {
      allLiterals = false;
      break;
    }
    literals.push(lit);
  }

  if (allLiterals) {
    if (literals.length === 1) {
      return `Schema.Literal(${JSON.stringify(literals[0])})`;
    }
    return `Schema.Literals([${literals.map((l) => JSON.stringify(l)).join(", ")}])`;
  }

  if (members.length === 1) {
    return emitSchemaExpr(members[0]!, ctx, indent, expanding);
  }

  const pad = " ".repeat(indent);
  const innerPad = " ".repeat(indent + 2);
  const rendered = members.map((m) => emitSchemaExpr(m, ctx, indent + 2, expanding));
  const multiline = rendered.some((r) => r.includes("\n")) || rendered.join(", ").length > 72;
  if (!multiline) {
    return `Schema.Union([${rendered.join(", ")}])`;
  }
  return `Schema.Union([\n${rendered.map((r) => `${innerPad}${r},`).join("\n")}\n${pad}])`;
}

function emitTaggedSchema(
  args: readonly SExpr[],
  ctx: EmitContext,
  indent: number,
  expanding: ReadonlySet<string>,
): string {
  let tagField = "_tag";
  let arms = args;
  if (args[0]?._tag === "Sym" && args[0].name === ":tag" && args[1]) {
    tagField = extractFieldName(args[1]) ?? "_tag";
    arms = args.slice(2);
  }

  const armSchemas = arms.map((arm) => {
    if (arm._tag === "Sym") {
      const ctor = arm.name.startsWith(":") ? arm.name.slice(1) : arm.name;
      return `Schema.Struct({ ${safeFieldName(tagField)}: Schema.Literal(${JSON.stringify(ctor)}) })`;
    }
    if (arm._tag === "List" && arm.items[0]?._tag === "Sym") {
      const ctor = arm.items[0].name.startsWith(":")
        ? arm.items[0].name.slice(1)
        : arm.items[0].name;
      const payload = arm.items[1];
      if (!payload) {
        return `Schema.Struct({ ${safeFieldName(tagField)}: Schema.Literal(${JSON.stringify(ctor)}) })`;
      }
      const payloadFields = extractStructFields(unwrapMetadata(payload));
      if (payloadFields !== undefined) {
        const merged: StructField[] = [
          {
            name: tagField,
            optional: false,
            type: { _tag: "Str", value: ctor, loc: arm.loc },
          },
          ...payloadFields,
        ];
        return emitStructSchema(merged, ctx, indent + 2, expanding);
      }
      const inner = emitSchemaExpr(payload, ctx, indent + 2, expanding);
      return `Schema.Struct({ ${safeFieldName(tagField)}: Schema.Literal(${JSON.stringify(ctor)}), value: ${inner} })`;
    }
    return ctx.unknownSchema;
  });

  if (armSchemas.length === 0) return "Schema.Never";
  if (armSchemas.length === 1) return armSchemas[0]!;
  const pad = " ".repeat(indent);
  const innerPad = " ".repeat(indent + 2);
  return `Schema.Union([\n${armSchemas.map((s) => `${innerPad}${s},`).join("\n")}\n${pad}])`;
}

function emitVariantSchema(
  args: readonly SExpr[],
  ctx: EmitContext,
  indent: number,
  expanding: ReadonlySet<string>,
): string {
  const arms: SExpr[] = [];
  for (const arm of args) {
    if (arm._tag === "Sym" && (arm.name === "&" || arm.name === ":*")) break;
    arms.push(arm);
  }
  if (arms.length === 0) return "Schema.Never";

  const allBare = arms.every((arm) => arm._tag === "Sym");
  if (allBare) {
    const lits = arms.map((arm) => {
      const sym = arm as Extract<SExpr, { _tag: "Sym" }>;
      return sym.name.startsWith(":") ? sym.name.slice(1) : sym.name;
    });
    if (lits.length === 1) return `Schema.Literal(${JSON.stringify(lits[0])})`;
    return `Schema.Literals([${lits.map((l) => JSON.stringify(l)).join(", ")}])`;
  }

  return emitTaggedSchema(arms, ctx, indent, expanding);
}

// =============================================================================
// Explicit TypeScript Type Emission (for recursive SCCs)
// =============================================================================

function emitExplicitTsDeclaration(
  tsName: string,
  rawBody: SExpr,
  ctx: EmitContext,
  exported: boolean,
): string[] {
  const prefix = exported ? "export " : "";
  const body = unwrapMetadata(rawBody);
  const structFields = extractStructFields(body);
  if (structFields !== undefined) {
    if (structFields.length === 0) {
      return [`${prefix}interface ${tsName} {}`];
    }
    const lines = [`${prefix}interface ${tsName} {`];
    for (const field of structFields) {
      const fieldType = emitTsType(field.type, ctx);
      const opt = field.optional ? "?" : "";
      lines.push(`  readonly ${safeFieldName(field.name)}${opt}: ${fieldType};`);
    }
    lines.push("}");
    return lines;
  }

  const tsType = emitTsType(body, ctx);
  return [`${prefix}type ${tsName} = ${tsType};`];
}

function emitTsType(
  rawExpr: SExpr,
  ctx: EmitContext,
  expanding: ReadonlySet<string> = new Set(),
): string {
  const expr = unwrapMetadata(rawExpr);

  const literal = extractScalarLiteral(expr);
  if (literal !== undefined) {
    return JSON.stringify(literal);
  }

  const structFields = extractStructFields(expr);
  if (structFields !== undefined) {
    if (structFields.length === 0) return "{}";
    const parts = structFields.map((field) => {
      const opt = field.optional ? "?" : "";
      return `readonly ${safeFieldName(field.name)}${opt}: ${emitTsType(field.type, ctx, expanding)}`;
    });
    return `{ ${parts.join("; ")} }`;
  }

  if (expr._tag === "Sym") {
    return emitSymbolTsType(expr.name, ctx);
  }

  if (expr._tag !== "List") return "unknown";

  const head = headSym(expr);
  if (!head) return "unknown";

  const expanded = expandGeneric(expr, ctx.generics, expanding);
  if (expanded) {
    const nextExpanding = new Set(expanding);
    nextExpanding.add(head);
    return emitTsType(expanded, ctx, nextExpanding);
  }

  const args = expr.items.slice(1);

  switch (head) {
    case "Option":
    case "Optional":
    case "Nullable": {
      const inner = args[0] ? emitTsType(args[0], ctx, expanding) : "unknown";
      return `${parenIfComplex(inner)} | null`;
    }

    case "List":
    case "Vector":
    case "Array": {
      const inner = args[0] ? emitTsType(args[0], ctx, expanding) : "unknown";
      return `readonly ${parenIfComplex(inner)}[]`;
    }

    case "Map":
    case "Record": {
      const key = args[0] ? emitTsType(args[0], ctx, expanding) : "string";
      const val = args[1] ? emitTsType(args[1], ctx, expanding) : "unknown";
      return `Readonly<Record<${key}, ${val}>>`;
    }

    case "Union":
    case "Enum": {
      if (args.length === 0) return "never";
      return args.map((a) => emitTsType(a, ctx, expanding)).join(" | ");
    }

    case "Brand": {
      return args[0] ? emitTsType(args[0], ctx, expanding) : "unknown";
    }

    case "Id": {
      return "string";
    }

    case "Tagged": {
      return emitTaggedTsType(args, ctx, expanding);
    }

    case "Variant": {
      const arms: SExpr[] = [];
      for (const arm of args) {
        if (arm._tag === "Sym" && (arm.name === "&" || arm.name === ":*")) break;
        arms.push(arm);
      }
      if (arms.length === 0) return "never";
      if (arms.every((arm) => arm._tag === "Sym")) {
        return arms
          .map((arm) => {
            const sym = arm as Extract<SExpr, { _tag: "Sym" }>;
            return JSON.stringify(sym.name.startsWith(":") ? sym.name.slice(1) : sym.name);
          })
          .join(" | ");
      }
      return emitTaggedTsType(arms, ctx, expanding);
    }

    default:
      return "unknown";
  }
}

function emitSymbolTsType(name: string, ctx: EmitContext): string {
  const override = ctx.overrides[name];
  if (override !== undefined) {
    return isDottedIdentifier(override) ? `Schema.Schema.Type<typeof ${override}>` : "unknown";
  }

  switch (name) {
    case "String":
    case "Str":
    case "Symbol":
    case "Keyword":
    case "DateTime":
    case "Duration":
    case "Bytes":
      return "string";
    case "Int":
    case "Float":
    case "Number":
    case "Num":
      return "number";
    case "Bool":
    case "Boolean":
      return "boolean";
    case "Null":
    case "Nil":
    case "Unit":
      return "null";
    case "Any":
      return "any";
    case "Never":
      return "never";
    case "Unknown":
    case "Json":
    case "Value":
    case "RuntimeExpr":
    case "Type":
    case "Syntax":
      return ctx.unknownSchema === DEFAULT_UNKNOWN_SCHEMA
        ? "unknown"
        : isDottedIdentifier(ctx.unknownSchema)
          ? `Schema.Schema.Type<typeof ${ctx.unknownSchema}>`
          : "unknown";
    default:
      if (ctx.activeNames.has(name)) {
        if (!ctx.exportTypes && !ctx.recursiveScc.has(name)) {
          return `Schema.Schema.Type<typeof ${toSchemaName(name)}>`;
        }
        return toTypeName(name);
      }
      return "unknown";
  }
}

function emitTaggedTsType(
  args: readonly SExpr[],
  ctx: EmitContext,
  expanding: ReadonlySet<string>,
): string {
  let tagField = "_tag";
  let arms = args;
  if (args[0]?._tag === "Sym" && args[0].name === ":tag" && args[1]) {
    tagField = extractFieldName(args[1]) ?? "_tag";
    arms = args.slice(2);
  }
  if (arms.length === 0) return "never";

  return arms
    .map((arm) => {
      if (arm._tag === "Sym") {
        const ctor = arm.name.startsWith(":") ? arm.name.slice(1) : arm.name;
        return `{ readonly ${safeFieldName(tagField)}: ${JSON.stringify(ctor)} }`;
      }
      if (arm._tag === "List" && arm.items[0]?._tag === "Sym") {
        const ctor = arm.items[0].name.startsWith(":")
          ? arm.items[0].name.slice(1)
          : arm.items[0].name;
        const payload = arm.items[1];
        if (!payload) {
          return `{ readonly ${safeFieldName(tagField)}: ${JSON.stringify(ctor)} }`;
        }
        const payloadFields = extractStructFields(unwrapMetadata(payload));
        if (payloadFields !== undefined) {
          const parts = [
            `readonly ${safeFieldName(tagField)}: ${JSON.stringify(ctor)}`,
            ...payloadFields.map((field) => {
              const opt = field.optional ? "?" : "";
              return `readonly ${safeFieldName(field.name)}${opt}: ${emitTsType(field.type, ctx, expanding)}`;
            }),
          ];
          return `{ ${parts.join("; ")} }`;
        }
        return `{ readonly ${safeFieldName(tagField)}: ${JSON.stringify(ctor)}; readonly value: ${emitTsType(payload, ctx, expanding)} }`;
      }
      return "unknown";
    })
    .join(" | ");
}

function parenIfComplex(ts: string): string {
  return ts.includes(" | ") || ts.includes(" & ") ? `(${ts})` : ts;
}

function isDottedIdentifier(expr: string): boolean {
  return /^[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$][A-Za-z0-9_$]*)*$/.test(expr);
}

function toTypeName(value: string): string {
  return value
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
}

function toSchemaName(value: string): string {
  return `${toTypeName(value)}Schema`;
}

function safeFieldName(name: string): string {
  return /^[$A-Z_][0-9A-Z_$]*$/i.test(name) ? name : JSON.stringify(name);
}
