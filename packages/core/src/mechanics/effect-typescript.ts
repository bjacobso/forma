/**
 * Generates an Effect 4 TypeScript module from mechanics declarations.
 *
 * Schemas become `Schema` constants with a same-named type, errors become
 * `Schema.TaggedError` classes, services become `Context.Service` classes,
 * pure functions become arrow functions, operations become functions
 * returning `Effect.gen` programs, and layers become `Layer` constants.
 *
 * Generation is type-directed: it uses the mechanics checker's results (and
 * runs the checker when none are supplied) and throws on a body it cannot
 * translate rather than emitting a placeholder program.
 *
 * @module
 */
import {
  collectReferencedIdentifiers,
  formatDeclarativeImports,
  type DeclarativeImportSpec,
  type DeclarativeImports,
} from "../descriptor/form-emitter.js";
import { authorNames } from "../diagnostic/diagnostic.js";
import type { JsonValue, PackageableDeclaration } from "../artifact/artifact.js";
import {
  arrowBody,
  builtinErrors,
  constantDependencies,
  isElseCondition,
  keywordName,
  parsePattern,
  Precedence,
  recordKey,
  type BuiltinEmitContext,
  type BuiltinEmission,
  type BuiltinImportName,
  type CheckedEffectInfo,
  type CheckedEffectProgram,
  type EffectType,
  type LayerInfo,
} from "./checked-contract.js";
import { inlineBrands, isFiniteMapKey, orderSchemaDeclarations, recursiveSchemaNames, schemaExpressionTs, type SchemaNaming } from "./effect-schema.js";
import {
  camelIdentifier,
  effectModules,
  generatedGlobals,
  isIdentifierName,
  propertyAccess,
  propertyName,
  typeName,
} from "./naming.js";
import { isIntMType } from "./hm-projection.js";
import {
  arrayItems,
  containsLiterals,
  isAssignable,
  isRecord,
  isSetVariable,
  requirementService,
  resolve,
  stringItems,
  typeFromJson,
  type MType,
  widenLiteral,
  type Provenance,
} from "./types.js";

export interface MechanicsEffectTypeScriptModule {
  readonly code: string;
  readonly operationNames: readonly string[];
}

export interface MechanicsEffectTypeScriptOptions {
  /** UTF-16 identifier start and exclusive declaration end after standalone module layout. */
  readonly onValueExport?: (name: string, identifier: string, offset: number, endOffset?: number) => void;
  /** Standalone type and codec exports can share one source declaration. */
  readonly onTypeExport?: (name: string, identifier: string, offset: number) => void;
  /** Checked metadata produced by a solver-neutral Effect checker. */
  readonly check?: CheckedEffectInfo;
  /** Resolved names owned by dependency modules; never synthesize their brands. */
  readonly externalNames?: ReadonlySet<string>;
  /** Only these resolved declarations are public in a linked file module. */
  readonly exports?: ReadonlySet<string>;
  /** Declarative imports from a prelude manifest, pruned to referenced identifiers. */
  readonly imports?: DeclarativeImports;
}

type JsonRecord = Readonly<Record<string, JsonValue>>;

type Module =
  | "Record"
  | "Schedule"
  | "Stream"
  | "Cause"
  | "Config"
  | "Context"
  | "Duration"
  | "Effect"
  | "Equal"
  | "Fiber"
  | "Layer"
  | "Option"
  | "Ref"
  | "Result"
  | "Schema"
  | "Scope";

const schemaNaming: SchemaNaming = { schemaConst: typeName };

/** Lines longer than this are broken across lines. */
const maxWidth = 100;

export function generateCheckedEffectTypeScriptModule(
  program: CheckedEffectProgram,
  options: Omit<MechanicsEffectTypeScriptOptions, "check"> = {},
): MechanicsEffectTypeScriptModule {
  return generateMechanicsEffectTypeScriptModule(program.declarations, { ...options, check: program.info });
}

export function generateMechanicsEffectTypeScriptModule(
  declarations: readonly PackageableDeclaration[],
  options: MechanicsEffectTypeScriptOptions = {},
): MechanicsEffectTypeScriptModule {
  const info = options.check;
  if (!info) {
    throw new Error("Effect TypeScript: checked metadata is required (pass { check } or use generateCheckedEffectTypeScriptModule)");
  }
  const generated = new Generator(declarations, info, options.externalNames, options.exports !== undefined, options.imports)
    .module(options.exports ? {} : options);
  if (!options.exports) return generated;
  const publicNames = new Set([...options.exports].flatMap(name => [typeName(name), camelIdentifier(name), `${typeName(name)}Constructors`]));
  return { ...generated, code: generated.code.replace(/^export (const|class|type) ([A-Za-z_$][\w$]*)/gm, (line, kind:string, name:string) => publicNames.has(name) ? line : `${kind} ${name}`) };
}

const Prec = Precedence;
type Prec = number;

interface Expr {
  readonly code: string;
  readonly prec: Prec;
}

const atom = (code: string): Expr => ({ code, prec: Prec.Postfix });

/** A renderer that lays out an expression starting at a given indent. */
type Render = (indent: string) => string;

/**
 * Lexical names: Forma names map to TypeScript identifiers, and a binding is
 * renamed when its identifier is already visible (so `const x = f(x)` never
 * hits the temporal dead zone). Sibling blocks may reuse names.
 */
class Names {
  private readonly bindings: Map<string, string>;
  private readonly taken: Set<string>;

  constructor(parent?: Names, reserved: Iterable<string> = [], sharedTaken?: Set<string>) {
    this.bindings = new Map(parent?.bindings);
    this.taken = sharedTaken ?? new Set([...(parent?.taken ?? []), ...reserved]);
  }

  /** A new JavaScript block (branch, callback, or generator body). */
  child(): Names {
    return new Names(this);
  }

  /**
   * New Forma bindings that are emitted into the current JavaScript block:
   * they shadow like a child scope but share its identifiers, so sibling
   * `do!` forms in one block never declare the same `const`.
   */
  sameBlock(): Names {
    return new Names(this, [], this.taken);
  }

  bind(name: string, preferred = camelIdentifier(name)): string {
    let candidate = preferred;
    let index = 2;
    while (this.taken.has(candidate)) candidate = `${preferred}${index++}`;
    this.taken.add(candidate);
    this.bindings.set(name, candidate);
    return candidate;
  }

  lookup(name: string): string | undefined {
    return this.bindings.get(name);
  }

  /** Makes a Forma name refer to an existing TypeScript expression. */
  alias(name: string, identifier: string): void {
    this.bindings.set(name, identifier);
  }

  isTaken(identifier: string): boolean {
    return this.taken.has(identifier);
  }
}

type Mode = "return" | "discard";

const reservedValues = new Set([...effectModules, ...generatedGlobals, "__formaInt", "__formaMod", "__formaQuot", "__formaEq", "__formaHasNaN"]);

/** Check the emitted spelling before offering an edit to a top-level value. */
export function isReservedEffectIdentifier(identifier: string): boolean {
  return reservedValues.has(identifier);
}

class Generator {
  private readonly imports = new Set<Module>();
  private needsIntCheck = false;
  private needsMod = false;
  private needsQuot = false;
  private needsEq = false;
  private readonly reserved = new Set(reservedValues);
  private serviceVars = new Map<string, string>();
  private contextVar: string | undefined;
  private typeVariables = new Map<number,string>();
  /** TypeScript names for the set variables of the operation being printed (RFC 0023). */
  private setVariableNames = new Map<string,string>();
  /** Dependent Pi parameter name -> TypeScript generic type parameter name. */
  private piTypeParams = new Map<string, string>();
  /** Return type cast for Pi functions/operations whose body narrows a generic param. */
  private piReturnCast: string | undefined;
  /**
   * Whether the value being rendered has a contextual type in TypeScript
   * (a typed parameter, a function's declared return, or a field of such a
   * value). Without one TypeScript widens literals, so records of schemas
   * with literal types get `satisfies`.
   */
  private contextual = false;
  /** Schemas whose constants reach themselves; they refer to each other through Schema.suspend. */
  private recursive: ReadonlySet<string> = new Set();
  /** Type parameters for parameterized GADT schemas (name -> lowercase Forma param names). */
  private readonly schemaTypeParams = new Map<string, readonly string[]>();
  /** Naming context with resolved Map key finiteness for the module being emitted. */
  private baseSchemaNaming: SchemaNaming = schemaNaming;

  constructor(
    private readonly declarations: readonly PackageableDeclaration[],
    private readonly info: CheckedEffectInfo,
    private readonly externalNames: ReadonlySet<string> = new Set(),
    private readonly linked = false,
    private readonly declarativeImports?: DeclarativeImports,
  ) {}

  module({ onValueExport, onTypeExport }: MechanicsEffectTypeScriptOptions): MechanicsEffectTypeScriptModule {
    const payloads = this.declarations.map((declaration) => declaration.payload).filter(isRecord);
    const of = (kind: string): readonly JsonRecord[] => payloads.filter((payload) => payload["kind"] === kind);
    const schemas = of("SchemaDef");
    const errors = of("ErrorDef");
    const classes = of("ClassDef");
    const services = of("ServiceDef");
    const functions = of("FunctionDef");
    const constants = of("ValueDef");
    const operations = of("EffectDef");
    const layers = of("LayerDef");
    for (const payload of [...functions, ...constants, ...operations]) this.reserved.add(camelIdentifier(String(payload["name"])));
    for (const payload of [...schemas, ...errors, ...classes, ...services, ...layers]) this.reserved.add(typeName(String(payload["name"])));

    const sections: string[][] = [];
    const bindings = new Map<string[], string>();
    const typeBindings = new Map<string[], string>();
    function valueSection(payload: JsonRecord, lines: string[]) {
      if (onValueExport) bindings.set(lines, String(payload["name"]));
      sections.push(lines);
    }
    const declared = new Set([...schemas, ...errors, ...classes].map((payload) => String(payload["name"])));
    const brands = inlineBrands(payloads).filter((brand) => !declared.has(brand.name) && !this.externalNames.has(brand.name));
    for (const name of this.externalNames) { this.reserved.add(typeName(name)); this.reserved.add(camelIdentifier(name)); }
    for (const brand of brands) this.reserved.add(typeName(brand.name));
    for (const payload of schemas) {
      const tp = stringItems(payload["typeParams"]);
      if (tp.length > 0) this.schemaTypeParams.set(String(payload["name"]), tp);
    }
    const data = orderSchemaDeclarations([
      ...brands.map((brand) => ({ name: brand.name, schema: brand.schema, kind: "SchemaDef" })),
      ...schemas.map((payload) => ({ name: String(payload["name"]), schema: payload["schema"] ?? null, kind: "SchemaDef" })),
      ...classes.map((payload) => ({ name: String(payload["name"]), schema: payload["schema"] ?? null, kind: "ClassDef" })),
      ...errors.map((payload) => ({ name: String(payload["name"]), schema: payload["schema"] ?? null, kind: "ErrorDef" })),
    ]);
    this.recursive = recursiveSchemaNames(data.filter((declaration) => declaration.kind === "SchemaDef"));
    const schemaDefinitions = new Map(data.map((declaration) => [declaration.name, declaration.schema]));
    this.baseSchemaNaming = {
      schemaConst: typeName,
      isFiniteKey: (key) => isFiniteMapKey(key, schemaDefinitions),
    };
    for (const declaration of data) {
      const lines = declaration.kind === "SchemaDef"
        ? this.schemaLines(declaration.name, declaration.schema, this.schemaTypeParams.get(declaration.name) ?? [])
        : this.classLines(declaration.name, declaration.schema, declaration.kind === "ErrorDef");
      if (onTypeExport && declared.has(declaration.name)) typeBindings.set(lines, declaration.name);
      sections.push(lines);
    }
    for (const service of services) {
      const lines = this.serviceLines(service);
      if (onTypeExport) typeBindings.set(lines, String(service["name"]));
      sections.push(lines);
    }
    // Functions and operations are arrow functions that only run when called,
    // so constants (which may call them while the module loads) come after.
    for (const fn of functions) valueSection(fn, this.functionLines(fn));
    for (const operation of operations) valueSection(operation, this.operationLines(operation));
    for (const constant of orderConstants(constants, constantDependencies(this.declarations))) valueSection(constant, this.constantLines(constant));
    for (const layer of orderLayers(layers)) sections.push(this.layerLines(layer));

    if (this.needsEq) sections.unshift([
      "const __formaHasNaN = <A>(value: A): boolean => {",
      "  if (typeof value === \"number\") return Number.isNaN(value);",
      "  if (typeof value !== \"object\" || value === null) return false;",
      "  return Object.values(value).some(__formaHasNaN);",
      "};",
      "const __formaEq = <A>(left: A, right: A): boolean => Equal.equals(left, right) && !__formaHasNaN(left);",
    ]);
    if (this.needsIntCheck || this.needsMod || this.needsQuot) sections.unshift([
      "const __formaInt = (value: number): number => {",
      "  if (!Number.isSafeInteger(value)) throw new RangeError(\"Int outside the safe integer range\");",
      "  return value === 0 ? 0 : value;",
      "};",
      ...(this.needsMod ? [
        "const __formaMod = (left: number, right: number): number => {",
        "  __formaInt(left); __formaInt(right);",
        "  if (right === 0) throw new RangeError(\"mod requires a nonzero divisor\");",
        "  return __formaInt(left % right);",
        "};",
      ] : []),
      ...(this.needsQuot ? [
        "const __formaQuot = (left: number, right: number): number => {",
        "  __formaInt(left); __formaInt(right);",
        "  if (right === 0) throw new RangeError(\"quot requires a nonzero divisor\");",
        "  return __formaInt(Math.trunc(left / right));",
        "};",
      ] : []),
    ]);
    const renderedSections = sections.map((lines) => lines.join("\n"));
    const body = renderedSections.join("\n\n");
    let header: string[] = [];
    if (this.declarativeImports) {
      const referenced = collectReferencedIdentifiers(body);
      const selected = new Map<string, DeclarativeImportSpec>();
      for (const [identifier, spec] of Object.entries(this.declarativeImports)) {
        if (referenced.has(identifier)) {
          selected.set(identifier, spec);
        }
      }
      for (const mod of this.imports) {
        selected.set(mod, { from: "effect", named: true });
      }
      const rendered = formatDeclarativeImports(selected);
      if (rendered.length > 0) header = [rendered, ""];
    } else {
      const imports = [...this.imports].sort();
      header = imports.length > 0 ? [`import { ${imports.join(", ")} } from "effect";`, ""] : [];
    }
    if (onValueExport || onTypeExport) {
      let offset = header.reduce((n, line) => n + line.length + 1, 0);
      for (const [i, section] of sections.entries()) {
        const name = bindings.get(section);
        if (onValueExport && name !== undefined) {
          const identifier = camelIdentifier(name);
          const prefix = "export const ";
          if (!renderedSections[i]!.startsWith(prefix + identifier)) throw new Error("Unexpected export layout for " + name);
          onValueExport(name, identifier, offset + prefix.length, offset + renderedSections[i]!.length);
        }
        const type = typeBindings.get(section);
        if (onTypeExport && type !== undefined) {
          const identifier = typeName(type);
          let lineOffset = offset;
          for (const line of section) {
            const prefix = ["export type ", "export const ", "export class "].find(p =>
              line.startsWith(p + identifier) && !/[\w$]/.test(line[p.length + identifier.length] ?? ""));
            if (prefix) onTypeExport(type, identifier, lineOffset + prefix.length);
            lineOffset += line.length + 1;
          }
        }
        offset += renderedSections[i]!.length + 2;
      }
    }
    return {
      code: `${[...header, body].join("\n").trimEnd()}\n`,
      operationNames: operations.map((operation) => String(operation["name"])),
    };
  }

  private use(module: Module): void {
    this.imports.add(module);
  }

  // -------------------------------------------------------------------------
  // Declarations
  // -------------------------------------------------------------------------

  private schemaLines(name: string, schema: JsonValue, typeParams: readonly string[] = []): string[] {
    this.use("Schema");
    const constName = typeName(name);
    const recursive = this.recursive.has(name);
    const naming: SchemaNaming = recursive
      ? {
          schemaConst: (reference) => this.recursive.has(reference) ? `Schema.suspend((): Schema.Codec<${typeName(reference)}> => ${typeName(reference)})` : typeName(reference),
          ...(this.baseSchemaNaming.isFiniteKey ? { isFiniteKey: this.baseSchemaNaming.isFiniteKey } : {}),
        }
      : this.baseSchemaNaming;
    const struct = isRecord(schema) && schema["kind"] === "Struct" ? arrayItems(schema["fields"]).filter(isRecord) : [];
    let expression = struct.length > 0 ? `Schema.Struct({\n${this.fieldLines(struct, "  ", naming).join("\n")}\n})` : schemaExpressionTs(schema, naming, true);
    if (`export const ${constName} = ${expression};`.length > maxWidth && expression.startsWith("Schema.Union([")) {
      expression = breakUnion(expression);
    }
    const tagged=this.linked && isRecord(schema) && schema["kind"] === "TaggedUnion";
    if (tagged && recursive) throw new Error(`Effect TypeScript: recursive tagged union ${name} cannot be branded in a linked module yet`);
    if (tagged) expression+=`.pipe(Schema.brand(${JSON.stringify(name)}))`;
    if (typeParams.length > 0 && isRecord(schema) && schema["kind"] === "TaggedUnion") {
      const tsParams = typeParams.map((p) => typeName(p));
      const paramList = tsParams.map((p) => `${p} = unknown`).join(", ");
      const paramMap = new Map(typeParams.map((p, i) => [p, tsParams[i]!]));
      const disc = String(schema["discriminator"] ?? "_tag");
      const variantTypes = arrayItems(schema["variants"])
        .filter(isRecord)
        .map((variant) => {
          const tag = String(variant["tag"]);
          const inner = variant["schema"];
          const fields = isRecord(inner) && inner["kind"] === "Struct" ? arrayItems(inner["fields"]).filter(isRecord) : [];
          const fieldParts = [
            `readonly ${propertyName(disc)}: ${JSON.stringify(tag)}`,
            ...fields
              .filter((f) => typeof f["name"] === "string" && f["name"] !== disc)
              .map((f) => {
                const fSchema = f["schema"];
                const optional = isRecord(fSchema) && fSchema["kind"] === "Optional";
                const raw = optional && isRecord(fSchema) ? fSchema["item"] : fSchema;
                return `readonly ${propertyName(String(f["name"]))}${optional ? "?" : ""}: ${this.gadtSchemaTypeTs(raw, paramMap)}`;
              }),
          ];
          const objType = `{ ${fieldParts.join("; ")} }`;
          const ret = variant["returnType"];
          if (isRecord(ret) && ret["kind"] === "Ref" && ret["name"] === name) {
            const retArgs = arrayItems(ret["args"]);
            if (retArgs.length === typeParams.length) {
              let guarded = objType;
              for (let i = typeParams.length - 1; i >= 0; i--) {
                const arg = retArgs[i]!;
                if (isRecord(arg) && (arg["kind"] === "Var" || arg["kind"] === "Ref") && arg["name"] === typeParams[i]) continue;
                const indexTs = this.gadtSchemaTypeTs(arg, new Map());
                guarded = `[${indexTs}] extends [${tsParams[i]!}] ? ${guarded} : never`;
              }
              return `(${guarded})`;
            }
          }
          return objType;
        });
      const typeLine = `export type ${constName}<${paramList}> =\n${variantTypes.map((t) => `  | ${t}`).join("\n")};`;
      const schemaLine = recursive
        ? `export const ${constName}: Schema.Codec<${constName}> = ${expression};`
        : `export const ${constName} = ${expression};`;
      return recursive ? [typeLine, schemaLine] : [schemaLine, typeLine];
    }
    // TypeScript cannot infer a type that refers to itself, so recursive schemas spell theirs out.
    const lines=recursive
      ? [`export type ${constName} = ${this.typeTs(typeFromJson(schema, this.info.env))};`, `export const ${constName}: Schema.Codec<${constName}> = ${expression};`]
      : [`export const ${constName} = ${expression};`, `export type ${constName} = typeof ${constName}.Type;`];
    if (tagged && isRecord(schema)) {
      const tag=String(schema["discriminator"] ?? "_tag");
      lines.push(`export const ${constName}Constructors = {`);
      for (const arm of arrayItems(schema["variants"]).filter(isRecord)) {
        const fields=typeFromJson(arm["schema"],this.info.env);
        const nonempty=fields.kind === "struct" && fields.fields.length>0;
        const parameter=nonempty ? `value: ${this.typeTs(fields)}` : "";
        lines.push(`  ${propertyName(String(arm["tag"]))}: (${parameter}): ${constName} => ${constName}.make({ ${nonempty ? "...value, " : ""}${propertyName(tag)}: ${JSON.stringify(arm["tag"])} }),`);
      }
      lines.push("};");
    }
    return lines;
  }

  private gadtSchemaTypeTs(node: JsonValue | undefined, paramMap: ReadonlyMap<string, string>): string {
    if (!isRecord(node)) return "unknown";
    switch (node["kind"]) {
      case "Var":
        return paramMap.get(String(node["name"])) ?? "unknown";
      case "Ref": {
        const refName = String(node["name"]);
        const refArgs = arrayItems(node["args"]);
        if (refArgs.length === 0 && /^[a-z]/.test(refName) && !refName.includes("__forma_")) {
          return paramMap.get(refName) ?? "unknown";
        }
        const base = typeName(refName);
        return refArgs.length > 0
          ? `${base}<${refArgs.map((a) => this.gadtSchemaTypeTs(a, paramMap)).join(", ")}>`
          : base;
      }
      case "Literal":
        return arrayItems(node["values"]).map((v) => JSON.stringify(v)).join(" | ") || "never";
      case "Array":
        return `ReadonlyArray<${this.gadtSchemaTypeTs(node["item"], paramMap)}>`;
      case "Option":
        this.use("Option");
        return `Option.Option<${this.gadtSchemaTypeTs(node["item"], paramMap)}>`;
      case "Optional":
        return this.gadtSchemaTypeTs(node["item"], paramMap);
      case "Struct": {
        const fields = arrayItems(node["fields"]).filter(isRecord);
        return fields.length === 0
          ? "{}"
          : `{ ${fields.map((f) => `readonly ${propertyName(String(f["name"]))}: ${this.gadtSchemaTypeTs(f["schema"], paramMap)}`).join("; ")} }`;
      }
      case "Intersect":
        return `(${arrayItems(node["members"]).map((m) => this.gadtSchemaTypeTs(m, paramMap)).join(" & ") || "unknown"})`;
      case "Annotated":
        return this.gadtSchemaTypeTs(node["schema"], paramMap);
      default:
        return this.typeTs(typeFromJson(node, this.info.env));
    }
  }

  private fieldLines(fields: readonly JsonRecord[], indent: string, naming: SchemaNaming = this.baseSchemaNaming): string[] {
    return fields.flatMap((field) =>
      typeof field["name"] === "string"
        ? [`${indent}${propertyName(field["name"])}: ${schemaExpressionTs(field["schema"], naming)},`]
        : [],
    );
  }

  /** `Schema.TaggedError` classes for errors and `Schema.Class` classes for data. */
  private classLines(name: string, schema: JsonValue, error: boolean): string[] {
    this.use("Schema");
    const className = typeName(name);
    const fields = isRecord(schema) ? arrayItems(schema["fields"]).filter(isRecord) : [];
    const head = error
      ? `export class ${className} extends Schema.TaggedError<${className}>()(${JSON.stringify(authorNames(name))}, {`
      : `export class ${className} extends Schema.Class<${className}>(${JSON.stringify(name)})({`;
    const body=this.linked ? `{ declare private readonly __formaNominal: void; }` : "{}";
    if (fields.length === 0) return [`${head}}) ${body}`];
    return [head, ...this.fieldLines(fields, "  "), `}) ${body}`];
  }

  private serviceLines(service: JsonRecord): string[] {
    this.use("Context");
    const name = String(service["name"]);
    const className = typeName(name);
    const methods = this.info.services.get(name);
    const lines = [`export class ${className} extends Context.Service<`, `  ${className},`, "  {"];
    for (const method of methods?.values() ?? []) {
      const params = method.params.map((param) => `${camelIdentifier(param.name)}: ${this.typeTs(param.type)}`).join(", ");
      lines.push(`    readonly ${propertyName(camelIdentifier(method.name))}: ${method.value ? "" : `(${params}) => `}${this.effectTypeTs(method.effect)};`);
    }
    lines.push("  }", `>()(${JSON.stringify(name)}) {}`);
    return lines;
  }

  private constantLines(constant: JsonRecord): string[] {
    const name = String(constant["name"]);
    const type = this.info.constants.get(name);
    const head = `export const ${camelIdentifier(name)}${type ? `: ${this.typeTs(type)}` : ""} =`;
    this.serviceVars = new Map();
    const inline = `${head} ${this.value(constant["value"], new Names(undefined, this.reserved), "").code};`;
    if (!inline.includes("\n") && inline.length <= maxWidth) return [inline];
    return [`${head} ${this.value(constant["value"], new Names(undefined, this.reserved), "").code};`];
  }

  private bindPiParams(
    params: readonly { readonly name: string; readonly type: MType; readonly dependentName?: string }[],
  ): readonly string[] {
    this.piTypeParams = new Map();
    const decls: string[] = [];
    const used = new Set<string>([
      ...this.reserved,
      ...this.typeVariables.values(),
      ...this.setVariableNames.values(),
    ]);
    for (const param of params) {
      if (!param.dependentName) continue;
      let candidate = typeName(param.dependentName);
      if (used.has(candidate)) candidate = `T${candidate}`;
      let suffix = 2;
      while (used.has(candidate)) candidate = `T${typeName(param.dependentName)}${suffix++}`;
      used.add(candidate);
      this.piTypeParams.set(param.dependentName, candidate);
      decls.push(`${candidate} extends ${this.typeTs(param.type)}`);
    }
    return decls;
  }

  private functionLines(fn: JsonRecord): string[] {
    const name = String(fn["name"]);
    const signature = this.info.functions.get(name);
    this.typeVariables = new Map();
    const variables=(type:MType):void=>{
      if (type.kind === "var" && !type.numeric && !this.typeVariables.has(type.id)) this.typeVariables.set(type.id,`A${this.typeVariables.size}`);
      for (const value of Object.values(type)) {
        if (Array.isArray(value)) value.forEach(v=>{if (v && typeof v === "object") {if ("kind" in v) variables(v as MType);else if ("type" in v) variables(v.type as MType);}});
        else if (value && typeof value === "object" && "kind" in value) variables(value as MType);
      }
    };
    signature?.params.forEach(p=>variables(p.type)); if (signature) variables(signature.result);
    const piDecls = this.bindPiParams(signature?.params ?? []);
    const names = new Names(undefined, this.reserved);
    this.serviceVars = new Map();
    const body = fn["body"];
    const params = (signature?.params ?? []).map(
      (param) => {
        const tsType = param.dependentName && this.piTypeParams.has(param.dependentName)
          ? this.piTypeParams.get(param.dependentName)!
          : this.typeTs(param.type);
        return `${names.bind(param.name, unusedPrefix(param.name, body))}: ${tsType}`;
      },
    );
    const returns = signature ? this.typeTs(signature.result) : "unknown";
    const allGenerics = [...this.typeVariables.values(), ...piDecls];
    const generics = allGenerics.length ? `<${allGenerics.join(", ")}>` : "";
    const head = signatureHead(camelIdentifier(name), params, returns, generics);
    const isPi = this.piTypeParams.size > 0;
    this.piReturnCast = isPi ? returns : undefined;
    try {
      const block = this.letBlock(body, names, "  ");
      if (block) return [`${head} {`, ...block, "};"].map((line, index) => (index === 0 ? line.replace(/ =>$/, " =>") : line));
      const rendered = this.contextualValue(body, names, "  ").code;
      const baseValue = rendered.startsWith("{") ? `(${rendered})` : rendered;
      const value = isPi ? `(${baseValue}) as unknown as (${returns})` : baseValue;
      const inline = `${head} ${value};`;
      if (!inline.includes("\n") && inline.length <= maxWidth) return [inline];
      if (!isPi && value.startsWith("({\n")) {
        // Hug a multi-line object literal: `=> ({` ... `});`
        const objectLines = this.contextualValue(body, names, "").code.split("\n");
        return [`${head} (${objectLines[0]}`, ...objectLines.slice(1, -1), `${objectLines.at(-1)!});`];
      }
      return [head, `  ${value};`];
    } finally {
      this.piTypeParams = new Map();
      this.piReturnCast = undefined;
    }
  }

  /** A function body that starts with `let` becomes statements and a return. */
  private letBlock(body: JsonValue | undefined, names: Names, indent: string): string[] | undefined {
    if (!isRecord(body) || body["kind"] !== "List") return undefined;
    const call = this.info.calls.get(body);
    if (call?.kind !== "special" || call.name !== "let") return undefined;
    const [bindingsNode, result] = arrayItems(body["items"]).slice(1);
    const scope = names.child();
    const lines = this.letBindings(bindingsNode, result, scope, indent, indent);
    const resultCode = this.contextualValue(result, scope, indent).code;
    const returnLine = this.piReturnCast
      ? `${indent}return (${resultCode}) as unknown as (${this.piReturnCast});`
      : `${indent}return ${resultCode};`;
    lines.push(...(this.letBlock(result, scope, indent) ?? [returnLine]));
    return lines;
  }

  /** `const` lines for a value-level `let`; bindings nothing reads are dropped (values are pure). */
  private letBindings(bindingsNode: JsonValue | undefined, result: JsonValue | undefined, scope: Names, lineIndent: string, indent: string): string[] {
    const pairs = isRecord(bindingsNode) ? arrayItems(bindingsNode["items"]) : [];
    const steps = [...letSteps(pairs), { value: result ?? null }];
    const lines: string[] = [];
    letSteps(pairs).forEach((step, index) => {
      if (step.binds === undefined || !referencedIn(steps.slice(index + 1), step.binds)) return;
      const value = this.value(step.value, scope, indent).code;
      lines.push(`${lineIndent}const ${scope.bind(step.binds)} = ${value};`);
    });
    return lines;
  }

  private operationLines(operation: JsonRecord): string[] {
    this.use("Effect");
    const name = String(operation["name"]);
    const signature = this.info.operations.get(name);
    const body = operation["body"];
    const names = new Names(undefined, this.reserved);
    const services = this.servicesUsed(body);
    // Parameters keep their names; a colliding service variable becomes `fooService`.
    const baseGenerics = signature ? this.bindSignatureVariables([...signature.params.map((param) => param.type), signature.result]) : "";
    const piDecls = this.bindPiParams(signature?.params ?? []);
    const generics = piDecls.length > 0
      ? `<${[...(baseGenerics ? [baseGenerics.slice(1, -1)] : []), ...piDecls].join(", ")}>`
      : baseGenerics;
    const params = (signature?.params ?? []).map(
      (param) => {
        const tsType = param.dependentName && this.piTypeParams.has(param.dependentName)
          ? this.piTypeParams.get(param.dependentName)!
          : this.typeTs(param.type);
        return `${names.bind(param.name, unusedPrefix(param.name, body))}: ${tsType}`;
      },
    );
    this.serviceVars = new Map();
    for (const service of services) this.serviceVars.set(service, bindService(names, service));
    const returns = signature ? this.effectTypeTs(signature.result) : "Effect.Effect<unknown>";
    this.piReturnCast = this.piTypeParams.size > 0 && signature ? this.typeTs(signature.result.success) : undefined;
    const lines = [operation["value"] === true ? `export const ${camelIdentifier(name)}: ${returns} =` : signatureHead(camelIdentifier(name), params, returns, generics), "  Effect.gen(function* () {"];
    for (const service of services) lines.push(`    const ${this.serviceVars.get(service)!} = yield* ${typeName(service)};`);
    lines.push(...this.statements(body, names, "    ", "return"));
    lines.push("  });");
    this.typeVariables = new Map();
    this.setVariableNames = new Map();
    this.piTypeParams = new Map();
    this.piReturnCast = undefined;
    return lines;
  }

  /**
   * Names the type and set variables of an operation signature: type
   * variables become `A0`, `A1`, error-set variables `E` (or `E1`, `E2`),
   * requirement-set variables `R` (or `R1`, `R2`). Returns the `<...>` list.
   */
  private bindSignatureVariables(types: readonly MType[]): string {
    this.typeVariables = new Map();
    this.setVariableNames = new Map();
    const errorKeys: string[] = [];
    const requirementKeys: string[] = [];
    const visit = (type: MType): void => {
      if (type.kind === "var" && !type.numeric && !this.typeVariables.has(type.id)) this.typeVariables.set(type.id, `A${this.typeVariables.size}`);
      if (type.kind === "effect" || type.kind === "stream") {
        for (const key of type.errors.keys()) if (isSetVariable(key) && !errorKeys.includes(key)) errorKeys.push(key);
        for (const key of type.requirements.keys()) if (isSetVariable(key) && !requirementKeys.includes(key)) requirementKeys.push(key);
      }
      for (const value of Object.values(type)) {
        if (Array.isArray(value)) value.forEach((item) => { if (item && typeof item === "object") { if ("kind" in item) visit(item as MType); else if ("type" in item) visit(item.type as MType); } });
        else if (value && typeof value === "object" && "kind" in value) visit(value as MType);
      }
    };
    types.forEach(visit);
    const unique = (base: string): string => {
      let candidate = base;
      while (this.reserved.has(candidate) || [...this.setVariableNames.values()].includes(candidate)) candidate = `${candidate}_`;
      return candidate;
    };
    errorKeys.forEach((key, index) => this.setVariableNames.set(key, unique(errorKeys.length === 1 ? "E" : `E${index + 1}`)));
    requirementKeys.forEach((key, index) => this.setVariableNames.set(key, unique(requirementKeys.length === 1 ? "R" : `R${index + 1}`)));
    const all = [...this.typeVariables.values(), ...this.setVariableNames.values()];
    return all.length > 0 ? `<${all.join(", ")}>` : "";
  }

  private layerLines(layer: JsonRecord): string[] {
    this.use("Layer");
    const name = String(layer["name"]);
    const info = this.info.layers.get(name);
    const implementation = layer["implementation"];
    const head = `export const ${typeName(name)}${info ? `: ${this.layerTypeTs(info)}` : ""} =`;
    if (isRecord(implementation) && implementation["kind"] === "Compose") {
      const expression = this.layerExpression(implementation["layer"], "");
      return `${head} ${expression};`.length <= maxWidth ? [`${head} ${expression};`] : [head, `  ${this.layerExpression(implementation["layer"], "  ")};`];
    }
    if (!isRecord(implementation) || implementation["kind"] !== "Service") {
      throw new Error(`Effect TypeScript: layer ${name} has no implementation`);
    }
    return this.serviceLayerLines(head, implementation, info);
  }

  private layerExpression(expr: JsonValue | undefined, indent: string): string {
    if (!isRecord(expr)) throw new Error("Effect TypeScript: invalid layer expression");
    switch (expr["kind"]) {
      case "LayerRef":
        return typeName(String(expr["name"]));
      case "LayerMerge": {
        const layers = arrayItems(expr["layers"]);
        if (layers.length === 1) return this.layerExpression(layers[0], indent);
        return layout("Layer.mergeAll", layers.map((item) => (inner: string) => this.layerExpression(item, inner)), indent);
      }
      case "LayerProvide":
      case "LayerProvideMerge": {
        const dependencies = arrayItems(expr["dependencies"]);
        const dependency: Render =
          dependencies.length === 1
            ? (inner) => this.layerExpression(dependencies[0], inner)
            : (inner) => layout("Layer.mergeAll", dependencies.map((item) => (deeper: string) => this.layerExpression(item, deeper)), inner);
        const fn = expr["kind"] === "LayerProvide" ? "Layer.provide" : "Layer.provideMerge";
        return layout(fn, [(inner) => this.layerExpression(expr["layer"], inner), dependency], indent);
      }
      default:
        throw new Error(`Effect TypeScript: unsupported layer expression ${String(expr["kind"])}`);
    }
  }

  private serviceLayerLines(head: string, implementation: JsonRecord, info: LayerInfo | undefined): string[] {
    const service = String(implementation["service"]);
    const serviceClass = typeName(service);
    const setup = arrayItems(implementation["setup"]).filter(isRecord);
    const methods = arrayItems(implementation["methods"]).filter(isRecord);
    const names = new Names(undefined, this.reserved);
    const captured = this.servicesUsed([...setup.map((binding) => binding["value"] ?? null), ...methods.map((method) => method["body"] ?? null)]);
    this.serviceVars = new Map();
    for (const dependency of captured) this.serviceVars.set(dependency, bindService(names, dependency));
    const contextServices = info?.contextServices ?? [];
    this.contextVar = contextServices.length > 0 ? names.bind("context:layer", "context") : undefined;

    const construction: string[] = [];
    for (const dependency of captured) construction.push(`    const ${this.serviceVars.get(dependency)!} = yield* ${typeName(dependency)};`);
    if (this.contextVar) {
      this.use("Effect");
      construction.push(`    const ${this.contextVar} = yield* Effect.context<${contextServices.map(typeName).join(" | ")}>();`);
    }
    const later: Step[] = [
      ...bindingSteps(setup),
      ...methods.map((method) => ({ value: { kind: "Lambda", params: method["params"] ?? [], body: method["body"] ?? null } })),
    ];
    setup.forEach((binding, index) => {
      construction.push(...this.bindingLines(binding, names, "    ", later.slice(index + 1)));
    });

    const entryIndent = construction.length === 0 ? "    " : "      ";
    const entries: string[] = [];
    for (const method of methods) {
      const scope = names.child();
      const params = stringItems(method["params"]).map((param) => scope.bind(param, unusedPrefix(param, method["body"])));
      const key = propertyName(camelIdentifier(String(method["name"])));
      const isValue = this.info.services.get(service)?.get(String(method["name"]))?.value;
      const prefix = `${entryIndent}${key}:${isValue ? "" : ` (${params.join(", ")}) =>`}`;
      const inline = this.effectExpression(method["body"], scope.child(), entryIndent);
      if (!inline.includes("\n") && `${prefix} ${inline},`.length <= maxWidth) {
        entries.push(`${prefix} ${inline},`);
      } else {
        const deeper = `${entryIndent}  `;
        entries.push(prefix, `${deeper}${this.effectExpression(method["body"], scope.child(), deeper)},`);
      }
    }
    this.contextVar = undefined;

    const shapeIndent = entryIndent.slice(2);
    const shape = [`${serviceClass}.of({`, ...entries, `${shapeIndent}})`];
    if (construction.length === 0) {
      return [`${head} Layer.succeed(`, `  ${serviceClass},`, `  ${shape[0]}`, ...shape.slice(1, -1), `${shape.at(-1)!},`, ");"];
    }
    this.use("Effect");
    return [
      `${head} Layer.effect(`,
      `  ${serviceClass},`,
      "  Effect.gen(function* () {",
      ...construction,
      `    return ${shape[0]}`,
      ...shape.slice(1, -1),
      `${shape.at(-1)!};`,
      "  }),",
      ");",
    ];
  }

  // -------------------------------------------------------------------------
  // Effect bodies
  // -------------------------------------------------------------------------

  /** Statements for an effect node inside an `Effect.gen` body. */
  private statements(node: JsonValue | undefined, names: Names, indent: string, mode: Mode): string[] {
    if (!isRecord(node)) throw new Error("Effect TypeScript: expected an effect body node");
    switch (node["kind"]) {
      case "Succeed":
        return this.valueStatement(node["value"], names, indent, mode);
      case "Pure":
        if (this.isEffectValue(node["value"])) {
          return this.yieldStatement(this.value(node["value"], names, indent).code, indent, mode);
        }
        return this.valueStatement(node["value"], names, indent, mode);
      case "Do":
      case "Let": {
        const lines: string[] = [];
        const scope = names.sameBlock();
        const bindings = arrayItems(node["bindings"]).filter(isRecord);
        const steps = [...bindingSteps(bindings), { value: node["body"] ?? null }, { value: node["forms"] ?? null }];
        bindings.forEach((binding, index) => {
          lines.push(...this.bindingLines(binding, scope, indent, steps.slice(index + 1)));
        });
        if (node["body"] !== undefined) {
          lines.push(...this.statements(node["body"], scope, indent, mode));
        } else {
          const forms = arrayItems(node["forms"]);
          forms.forEach((form, index) => {
            lines.push(...this.statements(form, scope, indent, index === forms.length - 1 ? mode : "discard"));
          });
          if (forms.length === 0 && mode === "return") lines.push(`${indent}return;`);
        }
        return lines;
      }
      case "Bind":
        return this.statements(node["value"], names, indent, mode);
      case "Step":
        return this.statements(node["body"], names, indent, mode);
      case "If":
        return [
          `${indent}if (${this.value(node["condition"], names, indent).code}) {`,
          ...this.statements(node["then"], names.child(), `${indent}  `, mode),
          `${indent}} else {`,
          ...this.statements(node["else"], names.child(), `${indent}  `, mode),
          `${indent}}`,
        ];
      case "When":
      case "Unless": {
        const condition = this.value(node["condition"], names, indent);
        const test = node["kind"] === "Unless" ? `!${wrap(condition, Prec.Unary)}` : condition.code;
        return [
          `${indent}if (${test}) {`,
          ...this.statements(node["body"], names.child(), `${indent}  `, "discard"),
          `${indent}}`,
          ...(mode === "return" ? [`${indent}return;`] : []),
        ];
      }
      case "Cond": {
        const lines: string[] = [];
        let hasElse = false;
        arrayItems(node["clauses"]).filter(isRecord).forEach((clause, index) => {
          if (isElseCondition(clause["condition"])) {
            hasElse = true;
            lines.push(index === 0 ? `${indent}{` : `${indent}} else {`);
          } else {
            const keyword = index === 0 ? `${indent}if` : `${indent}} else if`;
            lines.push(`${keyword} (${this.value(clause["condition"], names, indent).code}) {`);
          }
          lines.push(...this.statements(clause["body"], names.child(), `${indent}  `, mode));
        });
        lines.push(`${indent}}`);
        if (!hasElse && mode === "return") lines.push(`${indent}return;`);
        return lines;
      }
      case "Match":
        return this.matchStatements(node, names, indent, mode);
      case "Fail":
        this.use("Effect");
        return this.yieldStatement(`Effect.fail(${this.errorValue(node["error"], names, indent)})`, indent, mode);
      default:
        return this.yieldStatement(this.effectExpression(node, names, indent), indent, mode);
    }
  }

  private valueStatement(value: JsonValue | undefined, names: Names, indent: string, mode: Mode): string[] {
    if (mode === "discard") return [];
    if (isUnitLiteral(value)) return [`${indent}return;`];
    const block = this.letBlock(value, names, indent);
    if (block) return block;
    const code = this.value(value, names, indent).code;
    return [
      this.piReturnCast
        ? `${indent}return (${code}) as unknown as (${this.piReturnCast});`
        : `${indent}return ${code};`,
    ];
  }

  private yieldStatement(effect: string, indent: string, mode: Mode): string[] {
    if (mode === "return" && this.piReturnCast) {
      return [`${indent}return (yield* ${effect}) as unknown as (${this.piReturnCast});`];
    }
    return [`${indent}${mode === "return" ? "return " : ""}yield* ${effect};`];
  }

  private bindingLines(binding: JsonRecord, names: Names, indent: string, rest: readonly Step[]): string[] {
    const name = typeof binding["name"] === "string" ? binding["name"] : "_";
    const value = binding["value"];
    const used = name !== "_" && referencedIn(rest, name);
    const pure = isRecord(value) && (value["kind"] === "Pure" || value["kind"] === "Succeed") && !this.isEffectValue(value["value"]);
    if (pure) {
      if (!used) return [];
      const code = this.value(isRecord(value) ? value["value"] : undefined, names, indent).code;
      return [`${indent}const ${names.bind(name)} = ${code};`];
    }
    if (!used && isRecord(value) && ["If", "When", "Unless", "Cond", "Match"].includes(String(value["kind"]))) {
      return this.statements(value, names, indent, "discard");
    }
    const effect = this.effectExpression(value, names, indent);
    if (!used) return [`${indent}yield* ${effect};`];
    return [`${indent}const ${names.bind(name)} = yield* ${effect};`];
  }

  /** An expression evaluating to an Effect for the given node. */
  private effectExpression(node: JsonValue | undefined, names: Names, indent: string): string {
    if (!isRecord(node)) throw new Error("Effect TypeScript: expected an effect body node");
    switch (node["kind"]) {
      case "ServiceCall": {
        const callee = `${this.serviceVar(String(node["service"]))}.${camelIdentifier(String(node["method"]))}`;
        return node["value"] === true ? callee : layout(callee, this.argRenders(node["args"], names), indent);
      }
      case "OperationCall": {
        const call = layout(camelIdentifier(String(node["operation"])), this.argRenders(node["args"], names), indent);
        return this.withContext(node, call);
      }
      case "Succeed":
      case "Pure":
        if (node["kind"] === "Pure" && this.isEffectValue(node["value"])) return this.value(node["value"], names, indent).code;
        this.use("Effect");
        if (isUnitLiteral(node["value"])) return "Effect.void";
        return `Effect.succeed(${this.value(node["value"], names, indent).code})`;
      case "Fail":
        this.use("Effect");
        return `Effect.fail(${this.errorValue(node["error"], names, indent)})`;
      case "Bind":
        return this.effectExpression(node["value"], names, indent);
      case "Step":
        return this.effectExpression(node["body"], names, indent);
      case "Catch":
        this.use("Effect");
        return layout(
          "Effect.catchTag",
          [
            (inner) => this.effectExpression(node["body"], names, inner),
            () => JSON.stringify(String(node["errorType"])),
            (inner) => this.handler(String(node["binding"]), node["handler"], names, inner),
          ],
          indent,
        );
      case "CatchTags": {
        this.use("Effect");
        const handlers = arrayItems(node["handlers"]).filter(isRecord);
        if (handlers.at(-1)?.["errorType"] === "_") {
          const callback=names.child();
          const error=callback.bind("catch$error","error");
          return layout("Effect.catch",[
            inner=>this.effectExpression(node["body"],names,inner),
            inner=> {
              const branches=handlers.map(handler=> {
                const scope=callback.child();
                const binding=String(handler["binding"]);
                const bound=binding!=="_" && freeIn(handler["handler"],binding) ? scope.bind(binding) : undefined;
                const label=handler["errorType"]==="_" ? "default" : `case ${JSON.stringify(authorNames(String(handler["errorType"])))}`;
                return `${inner}    ${label}: {\n${bound ? `${inner}      const ${bound} = ${error};\n` : ""}${inner}      return ${this.effectExpression(handler["handler"],scope,`${inner}      `)};\n${inner}    }`;
              });
              return `(${error}) => {\n${inner}  switch (${error}._tag) {\n${branches.join("\n")}\n${inner}  }\n${inner}}`;
            },
          ],indent);
        }
        return layout(
          "Effect.catchTags",
          [
            (inner) => this.effectExpression(node["body"], names, inner),
            (inner) => {
              const deeper = `${inner}  `;
              const entries = handlers.map(
                (handler) =>
                  `${deeper}${propertyName(authorNames(String(handler["errorType"])))}: ${this.handler(String(handler["binding"]), handler["handler"], names, deeper)},`,
              );
              return `{\n${entries.join("\n")}\n${inner}}`;
            },
          ],
          indent,
        );
      }
      case "CatchAll":
        this.use("Effect");
        return layout(
          "Effect.catch",
          [
            (inner) => this.effectExpression(node["body"], names, inner),
            (inner) => this.handler(String(node["binding"]), node["handler"], names, inner),
          ],
          indent,
        );
      case "Handle":
        return this.handleExpression(node, names, indent);
      case "Combinator":
        return this.combinator(node, names, indent);
      case "Do":
      case "Let":
      case "If":
      case "When":
      case "Unless":
      case "Cond":
      case "Match":
        return this.gen(node, names, indent);
      default:
        throw new Error(`Effect TypeScript: unsupported effect body kind ${String(node["kind"])}`);
    }
  }

  /**
   * An effect that resolves its own services, used where they come from a
   * layer provided around it rather than from the enclosing function.
   */
  private serviceScope(node: JsonValue | undefined, names: Names, indent: string, filter?: ReadonlySet<string>): string {
    const allServices = this.servicesUsed(node);
    const services = filter ? allServices.filter((s) => filter.has(s)) : allServices;
    if (services.length === 0) return this.effectExpression(node, names, indent);
    const saved = this.serviceVars;
    this.serviceVars = new Map(saved);
    const scope = names.child();
    const inner = `${indent}  `;
    const lines = services.map((service) => {
      const variable = bindService(scope, service);
      this.serviceVars.set(service, variable);
      return `${inner}const ${variable} = yield* ${typeName(service)};`;
    });
    lines.push(...this.statements(node, scope, inner, "return"));
    this.serviceVars = saved;
    this.use("Effect");
    return `Effect.gen(function* () {\n${lines.join("\n")}\n${indent}})`;
  }

  private handleExpression(node: JsonRecord, names: Names, indent: string): string {
    this.use("Effect");
    const serviceEntries = arrayItems(node["services"]).filter(isRecord);
    const errorEntries = arrayItems(node["errors"]).filter(isRecord);
    const handledServices = new Set(serviceEntries.map((s) => String(s["service"] ?? "")));

    let current: Render = serviceEntries.length > 0
      ? (inner) => this.serviceScope(node["body"], names, inner, handledServices)
      : (inner) => this.effectExpression(node["body"], names, inner);

    for (const svcEntry of serviceEntries) {
      const svcName = String(svcEntry["service"] ?? "");
      const svcClass = typeName(svcName);
      const declaredMethods = this.info.services.get(svcName);
      const providedMethods = arrayItems(svcEntry["methods"]).filter(isRecord);
      const providedByName = new Map(providedMethods.map((m) => [String(m["method"] ?? ""), m]));
      const prev = current;

      const serviceObject: Render = (inner) => {
        const deeper = `${inner}  `;
        const lines: string[] = [];
        for (const m of providedMethods) {
          const mName = String(m["method"] ?? "");
          const key = propertyName(camelIdentifier(mName));
          const isValue = declaredMethods?.get(mName)?.value === true;
          const scope = names.child();
          const params = stringItems(m["params"]).map((p) => scope.bind(p, unusedPrefix(p, m["body"])));
          const prefix = `${deeper}${key}:${isValue ? "" : ` (${params.join(", ")}) =>`}`;
          const rendered = this.effectExpression(m["body"], scope.child(), deeper);
          if (!rendered.includes("\n") && `${prefix} ${rendered},`.length <= maxWidth) {
            lines.push(`${prefix} ${rendered},`);
          } else {
            const bodyIndent = `${deeper}  `;
            lines.push(prefix, `${bodyIndent}${this.effectExpression(m["body"], scope.child(), bodyIndent)},`);
          }
        }
        // Any remaining declared methods not overridden by this handle clause delegate to the outer service if in scope, or die.
        for (const [mName, sig] of declaredMethods ?? []) {
          if (providedByName.has(mName)) continue;
          const key = propertyName(camelIdentifier(mName));
          const outerVar = this.serviceVars.get(svcName);
          if (outerVar) {
            lines.push(`${deeper}${key}: ${outerVar}.${key},`);
          } else if (sig.value) {
            lines.push(`${deeper}${key}: Effect.die(${JSON.stringify(`Unhandled service member: ${svcName}.${mName}`)}),`);
          } else {
            lines.push(`${deeper}${key}: () => Effect.die(${JSON.stringify(`Unhandled service method: ${svcName}.${mName}`)}),`);
          }
        }
        return `${svcClass}.of({\n${lines.join("\n")}\n${inner}})`;
      };

      current = (inner) => layout("Effect.provideService", [prev, () => svcClass, serviceObject], inner);
    }

    if (errorEntries.length === 1) {
      const only = errorEntries[0]!;
      const errType = String(only["errorType"] ?? "_");
      const binding = String(only["binding"] ?? "_");
      const prev = current;
      if (errType === "_") {
        current = (inner) =>
          `${prev(inner)}.pipe(${layout("Effect.catch", [(deeper) => this.handler(binding, only["handler"], names, deeper)], inner)})`;
      } else {
        current = (inner) =>
          `${prev(inner)}.pipe(${layout(
            "Effect.catchTag",
            [() => JSON.stringify(authorNames(errType)), (deeper) => this.handler(binding, only["handler"], names, deeper)],
            inner,
          )})`;
      }
    } else if (errorEntries.length > 1) {
      const prev = current;
      if (errorEntries.at(-1)?.["errorType"] === "_") {
        current = (inner) => {
          const callback = names.child();
          const error = callback.bind("catch$error", "error");
          const catchCall = layout(
            "Effect.catch",
            [
              (deeper) => {
                const branches = errorEntries.map((handler) => {
                  const scope = callback.child();
                  const binding = String(handler["binding"]);
                  const bound = binding !== "_" && freeIn(handler["handler"], binding) ? scope.bind(binding) : undefined;
                  const label = handler["errorType"] === "_" ? "default" : `case ${JSON.stringify(authorNames(String(handler["errorType"])))}`;
                  return `${deeper}    ${label}: {\n${bound ? `${deeper}      const ${bound} = ${error};\n` : ""}${deeper}      return ${this.effectExpression(handler["handler"], scope, `${deeper}      `)};\n${deeper}    }`;
                });
                return `(${error}) => {\n${deeper}  switch (${error}._tag) {\n${branches.join("\n")}\n${deeper}  }\n${deeper}}`;
              },
            ],
            inner,
          );
          return `${prev(inner)}.pipe(${catchCall})`;
        };
      } else {
        current = (inner) => {
          const catchCall = layout(
            "Effect.catchTags",
            [
              (deeper) => {
                const entryIndent = `${deeper}  `;
                const entries = errorEntries.map(
                  (handler) =>
                    `${entryIndent}${propertyName(authorNames(String(handler["errorType"])))}: ${this.handler(String(handler["binding"]), handler["handler"], names, entryIndent)},`,
                );
                return `{\n${entries.join("\n")}\n${deeper}}`;
              },
            ],
            inner,
          );
          return `${prev(inner)}.pipe(${catchCall})`;
        };
      }
    }

    return this.withContext(node, current(indent));
  }

  private gen(node: JsonValue | undefined, names: Names, indent: string): string {
    this.use("Effect");
    const lines = this.statements(node, names.child(), `${indent}  `, "return");
    return `Effect.gen(function* () {\n${lines.join("\n")}\n${indent}})`;
  }

  private handler(binding: string, handler: JsonValue | undefined, names: Names, indent: string): string {
    const scope = names.child();
    const param = binding !== "_" && freeIn(handler, binding) ? scope.bind(binding) : "";
    return `(${param}) => ${this.effectExpression(handler, scope, indent)}`;
  }

  private lambda(node: JsonValue | undefined, names: Names, indent: string): string {
    if (!isRecord(node) || node["kind"] !== "Lambda") throw new Error("Effect TypeScript: expected (fn [...] effect)");
    const scope = names.child();
    const params = stringItems(node["params"]).map((param) => scope.bind(param, unusedPrefix(param, node["body"])));
    return `(${params.join(", ")}) => ${this.effectExpression(node["body"], scope, indent)}`;
  }

  private withContext(node: JsonRecord, call: string): string {
    if (!this.contextVar || !this.info.contextCalls.has(node)) return call;
    this.use("Effect");
    return `Effect.provideContext(${call}, ${this.contextVar})`;
  }

  /** Arguments to typed parameters, which give their values a contextual type. */
  private argRenders(args: JsonValue | undefined, names: Names): Render[] {
    return arrayItems(args).map((arg) => (inner: string) => this.contextualValue(arg, names, inner).code);
  }

  /** A `(fn ...)` literal or a builtin passed as a function. */
  private isCallback(node: JsonValue | undefined): boolean {
    return isFnLiteral(node) || (isRecord(node) && node["kind"] === "Var" && this.info.calls.get(node)?.kind === "builtin");
  }

  private contextualValue(node: JsonValue | undefined, names: Names, indent: string): Expr {
    this.contextual = true;
    return this.value(node, names, indent);
  }

  private combinator(node: JsonRecord, names: Names, indent: string): string {
    this.use("Effect");
    const name = String(node["name"]);
    const args = arrayItems(node["args"]);
    const effect = (index: number): Render => (inner) => this.effectExpression(args[index], names, inner);
    // Callbacks passed to Effect functions are contextually typed by them.
    const value = (index: number): Render => (inner) =>
      (this.isCallback(args[index]) ? this.contextualValue(args[index], names, inner) : this.value(args[index], names, inner)).code;
    const lambda = (index: number): Render => (inner) => {
      const callback = args[index];
      // A declared operation passed by name is a callback as it stands.
      if (isRecord(callback) && callback["kind"] === "Var") return this.value(callback, names, inner).code;
      return this.lambda(callback, names, inner);
    };
    const option = (key: string): JsonValue | undefined => {
      for (const entry of arrayItems(node["options"])) {
        if (isRecord(entry) && entry["key"] === key) return entry["value"];
      }
      return undefined;
    };
    const concurrency = (): Render[] => {
      const setting = option("concurrency");
      if (setting === undefined) return [];
      const keyword = keywordName(setting);
      return [(inner) => `{ concurrency: ${keyword !== undefined ? JSON.stringify(keyword) : this.value(setting, names, inner).code} }`];
    };
    const call = (callee: string, renders: readonly Render[]): string => layout(callee, renders, indent);
    switch (name) {
      case "scoped":
        return call("Effect.scoped", [effect(0)]);
      case "acquire-release":
        return call("Effect.acquireRelease", [effect(0), lambda(1)]);
      case "ensuring":
        return call("Effect.ensuring", [effect(0), effect(1)]);
      case "add-finalizer":
        return call("Effect.addFinalizer", [(inner) => `() => ${this.effectExpression(args[0], names, inner)}`]);
      case "all": {
        const collection = args[0];
        if (!isRecord(collection)) throw new Error("Effect TypeScript: all expects effects");
        if (collection["kind"] === "EffectRecord") {
          const entries = arrayItems(collection["entries"]).filter(isRecord);
          const record: Render = (inner) => {
            const deeper = `${inner}  `;
            const lines = entries.map(
              (entry) => `${deeper}${propertyName(String(entry["key"]))}: ${this.effectExpression(entry["value"], names, deeper)},`,
            );
            return `{\n${lines.join("\n")}\n${inner}}`;
          };
          return call("Effect.all", [record, ...concurrency()]);
        }
        const items = arrayItems(collection["items"]);
        const vector: Render = (inner) => {
          const rendered = items.map((item) => this.effectExpression(item, names, inner));
          const inline = `[${rendered.join(", ")}]`;
          if (!inline.includes("\n") && inner.length + inline.length <= maxWidth) return inline;
          const deeper = `${inner}  `;
          return `[\n${items.map((item) => `${deeper}${this.effectExpression(item, names, deeper)},`).join("\n")}\n${inner}]`;
        };
        return call("Effect.all", [vector, ...concurrency()]);
      }
      case "for-each":
        return call("Effect.forEach", [value(0), lambda(1), ...concurrency()]);
      case "race":
        return call("Effect.race", [effect(0), effect(1)]);
      case "fork":
        return call("Effect.forkChild", [effect(0)]);
      case "join":
        this.use("Fiber");
        return call("Fiber.join", [value(0)]);
      case "interrupt":
        this.use("Fiber");
        return call("Fiber.interrupt", [value(0)]);
      case "sleep":
        return call("Effect.sleep", [value(0)]);
      case "timeout":
        return call("Effect.timeout", [effect(0), value(1)]);
      case "retry":
      case "repeat": {
        const policy = (["times", "schedule"] as const).flatMap((key) => {
          const setting = option(key);
          return setting === undefined ? [] : [(inner: string) => `${key}: ${this.value(setting, names, inner).code}`];
        });
        return call(name === "retry" ? "Effect.retry" : "Effect.repeat", [effect(0), (inner) => objectLiteral(policy, inner)]);
      }
      case "map-error":
        return call("Effect.mapError", [effect(0), value(1)]);
      case "or-else-succeed": {
        // The fallback's return type is stated so TypeScript does not widen literals.
        const success = this.info.effectTypes.get(node)?.success;
        const returns = success ? `: ${this.typeTs(success)}` : "";
        return call("Effect.orElseSucceed", [effect(0), (inner) => `()${returns} => ${arrowBody(this.contextualValue(args[1], names, inner).code)}`]);
      }
      case "or-die":
        return call("Effect.orDie", [effect(0)]);
      case "option":
        return call("Effect.option", [effect(0)]);
      case "result":
        return call("Effect.result", [effect(0)]);
      case "provide": {
        // Inside a layer method, what the provided layer leaves unsatisfied comes from the captured context.
        const provided = call("Effect.provide", [(inner) => this.serviceScope(args[0], names, inner), value(1)]);
        return this.withContext(node, provided);
      }
      case "log":
        return call("Effect.log", args.map((_, index) => value(index)));
      case "clock-now":
        this.use("Effect");
        return "Effect.clockWith((clock) => clock.currentTimeMillis)";
      case "ref-make": {
        this.use("Ref");
        const type = this.info.effectTypes.get(node)?.success;
        const item = type?.kind === "ref" ? `<${this.typeTs(type.item)}>` : "";
        return call(`Ref.make${item}`, [value(0)]);
      }
      case "ref-get":
        this.use("Ref");
        return call("Ref.get", [value(0)]);
      case "ref-set":
        this.use("Ref");
        return call("Ref.set", [value(0), value(1)]);
      case "ref-update":
        this.use("Ref");
        return call("Ref.update", [value(0), value(1)]);
      case "config": {
        this.use("Config");
        const type = this.info.effectTypes.get(node)?.success;
        const reader = `Config.${type?.kind === "prim" ? configReader(type.name) : "String"}(${this.value(args[1], names, indent).code})`;
        const fallback = option("default");
        return fallback === undefined ? reader : call("Config.withDefault", [() => reader, (inner) => this.value(fallback, names, inner).code]);
      }
      case "decode": {
        this.use("Schema");
        const type = this.info.effectTypes.get(node)?.success;
        const refArg =
          isRecord(args[0]) &&
          isRecord(args[0]["type"]) &&
          args[0]["type"]["kind"] === "Ref" &&
          typeof args[0]["type"]["name"] === "string"
            ? args[0]["type"]["name"]
            : undefined;
        const schemaName = type?.kind === "named" || type?.kind === "class" ? type.name : refArg;
        const schema = schemaName ? typeName(schemaName) : "Schema.Unknown";
        return call(`Schema.decodeUnknownEffect(${schema})`, [value(1)]);
      }
      default:
        throw new Error(`Effect TypeScript: unsupported combinator ${name}`);
    }
  }

  private matchStatements(node: JsonRecord, names: Names, indent: string, mode: Mode): string[] {
    const shape = this.info.matches.get(node);
    if (!shape) throw new Error("Effect TypeScript: match was not checked");
    const lines: string[] = [];
    let subject = this.value(node["value"], names, indent).code;
    if (!isIdentifierName(subject)) {
      const temp = names.bind("match:subject", "matched");
      lines.push(`${indent}const ${temp} = ${subject};`);
      subject = temp;
    }
    const arms = arrayItems(node["arms"]).filter(isRecord).map((arm) => ({ pattern: parsePattern(arm["pattern"],shape.kind), body: arm["body"] }));
    const armFor = (tag: string) => arms.find((arm) => arm.pattern?.tag === tag) ?? arms.find((arm) => arm.pattern?.tag === "_");
    const armLines = (arm: (typeof arms)[number] | undefined, payload: string | undefined, inner: string): string[] => {
      if (!arm) return mode === "return" ? [`${inner}return;`] : [];
      const scope = names.child();
      const out: string[] = [];
      const binding = arm.pattern?.binding;
      if (arm.pattern?.tag === "_") payload = subject;
      if (binding && binding !== "_" && payload !== undefined && freeIn(arm.body, binding)) {
        out.push(`${inner}const ${scope.bind(binding)} = ${payload};`);
      }
      out.push(...this.statements(arm.body, scope, inner, mode));
      return out;
    };

    if (shape.kind === "option" || shape.kind === "result") {
      const isOption = shape.kind === "option";
      this.use(isOption ? "Option" : "Result");
      const test = isOption ? "Option.isSome" : "Result.isSuccess";
      lines.push(`${indent}if (${test}(${subject})) {`);
      lines.push(...armLines(armFor(isOption ? "some" : "success"), `${subject}.${isOption ? "value" : "success"}`, `${indent}  `));
      lines.push(`${indent}} else {`);
      lines.push(...armLines(armFor(isOption ? "none" : "failure"), isOption ? undefined : `${subject}.failure`, `${indent}  `));
      lines.push(`${indent}}`);
      return lines;
    }

    const discriminant = shape.kind === "tagged" ? propertyAccess(subject, shape.discriminator) : subject;
    lines.push(`${indent}switch (${discriminant}) {`);
    for (const arm of arms) {
      const tag = arm.pattern?.tag;
      if (tag === undefined) continue;
      lines.push(tag === "_" ? `${indent}  default: {` : `${indent}  case ${JSON.stringify(shape.kind === "literal" ? (arm.pattern?.value ?? tag) : tag)}: {`);
      lines.push(...armLines(arm, subject, `${indent}    `));
      if (mode === "discard") lines.push(`${indent}    break;`);
      lines.push(`${indent}  }`);
    }
    lines.push(`${indent}}`);
    return lines;
  }

  private errorValue(error: JsonValue | undefined, names: Names, indent: string): string {
    if (typeof error === "string") return `new ${typeName(error)}({})`;
    if (isRecord(error) && error["kind"] === "Error") return this.newError(String(error["errorType"]), error["payload"], names, indent);
    return this.value(error, names, indent).code;
  }

  private newError(name: string, payload: JsonValue | undefined, names: Names, indent: string): string {
    if (payload === undefined) return `new ${typeName(name)}({})`;
    return `new ${typeName(name)}(${this.contextualValue(payload, names, indent).code})`;
  }

  private serviceVar(service: string): string {
    const variable = this.serviceVars.get(service);
    if (!variable) throw new Error(`Effect TypeScript: service ${service} is not in scope`);
    return variable;
  }

  private servicesUsed(node: JsonValue | undefined): readonly string[] {
    const services = new Set<string>();
    const visit = (item: JsonValue | undefined): void => {
      if (Array.isArray(item)) {
        item.forEach(visit);
        return;
      }
      if (!isRecord(item)) return;
      if (item["kind"] === "ServiceCall" && typeof item["service"] === "string") services.add(item["service"]);
      const call = this.info.calls.get(item);
      if (call?.kind === "service") services.add(call.service);
      if (item["kind"] === "Combinator" && item["name"] === "provide") {
        // The provided effect gets its services from the layer, inside its own scope.
        arrayItems(item["args"]).slice(1).forEach(visit);
        return;
      }
      if (item["kind"] === "Handle") {
        const handledMethods = new Map<string, Set<string>>();
        for (const svcEntry of arrayItems(item["services"]).filter(isRecord)) {
          const svcName = String(svcEntry["service"] ?? "");
          const set = handledMethods.get(svcName) ?? new Set<string>();
          for (const m of arrayItems(svcEntry["methods"]).filter(isRecord)) {
            set.add(String(m["method"] ?? ""));
            visit(m["body"]);
          }
          handledMethods.set(svcName, set);
        }
        for (const errEntry of arrayItems(item["errors"]).filter(isRecord)) {
          visit(errEntry["handler"]);
        }
        // Visit body for services NOT handled by this Handle (or unhandled methods of partially-handled services).
        const visitBody = (sub: JsonValue | undefined): void => {
          if (Array.isArray(sub)) { sub.forEach(visitBody); return; }
          if (!isRecord(sub)) return;
          if (sub["kind"] === "ServiceCall" && typeof sub["service"] === "string") {
            const svc = sub["service"];
            const method = typeof sub["method"] === "string" ? sub["method"] : "";
            const handled = handledMethods.get(svc);
            if (!handled || !handled.has(method)) services.add(svc);
          }
          const subCall = this.info.calls.get(sub);
          if (subCall?.kind === "service") {
            const handled = handledMethods.get(subCall.service);
            if (!handled || !handled.has(subCall.method)) services.add(subCall.service);
          }
          if (sub["kind"] === "Combinator" && sub["name"] === "provide") {
            arrayItems(sub["args"]).slice(1).forEach(visitBody);
            return;
          }
          for (const [k, v] of Object.entries(sub)) {
            if (k !== "span" && k !== "effect") visitBody(v);
          }
        };
        visitBody(item["body"]);
        return;
      }
      for (const [key, value] of Object.entries(item)) {
        if (key !== "span" && key !== "effect") visit(value);
      }
    };
    visit(node);
    return [...services].sort();
  }

  private isScalarEqualityType(type: MType | undefined, seen: ReadonlySet<string> = new Set()): boolean {
    if (!type) return false;
    if (type.kind === "named") {
      if (seen.has(type.name)) return false;
      const resolved = resolve(type, this.info.env);
      if (resolved === type) return false;
      return this.isScalarEqualityType(resolved, new Set([...seen, type.name]));
    }
    const widened = widenLiteral(type);
    switch (widened.kind) {
      case "prim":
        return (
          widened.name === "String" ||
          widened.name === "Int" ||
          widened.name === "Float" ||
          widened.name === "Bool" ||
          widened.name === "Unit" ||
          widened.name === "Null"
        );
      case "literal":
      case "never":
        return true;
      case "brand":
        return this.isScalarEqualityType(widened.base, seen);
      case "union":
        return widened.members.length > 0 && widened.members.every((member) => this.isScalarEqualityType(member, seen));
      case "var":
        return widened.numeric === true;
      default:
        return false;
    }
  }

  private mayBeFloat(type: MType | undefined, seen: ReadonlySet<string> = new Set()): boolean {
    if (!type) return true;
    if (type.kind === "named") {
      if (seen.has(type.name)) return false;
      const resolved = resolve(type, this.info.env);
      if (resolved === type) return false;
      return this.mayBeFloat(resolved, new Set([...seen, type.name]));
    }
    const widened = widenLiteral(type);
    switch (widened.kind) {
      case "prim":
        return widened.name === "Float";
      case "brand":
        return this.mayBeFloat(widened.base, seen);
      case "union":
        return widened.members.some((member) => this.mayBeFloat(member, seen));
      case "var":
        return true;
      default:
        return false;
    }
  }

  private mayBeNullish(type: MType | undefined, seen: ReadonlySet<string> = new Set()): boolean {
    if (!type) return false;
    if (type.kind === "named") {
      if (seen.has(type.name)) return false;
      const resolved = resolve(type, this.info.env);
      if (resolved === type) return false;
      return this.mayBeNullish(resolved, new Set([...seen, type.name]));
    }
    switch (type.kind) {
      case "prim":
        return type.name === "Unit" || type.name === "Null";
      case "brand":
        return this.mayBeNullish(type.base, seen);
      case "union":
        return type.members.some((member) => this.mayBeNullish(member, seen));
      case "unknown":
        return true;
      case "var":
        return type.numeric !== true;
      default:
        return false;
    }
  }

  private isRecordLikeType(type: MType | undefined, seen: ReadonlySet<string> = new Set()): boolean {
    if (!type) return false;
    if (type.kind === "named") {
      if (seen.has(type.name)) return false;
      const resolved = resolve(type, this.info.env);
      if (resolved === type) return false;
      return this.isRecordLikeType(resolved, new Set([...seen, type.name]));
    }
    switch (type.kind) {
      case "struct":
      case "map":
      case "class":
      case "intersect":
        return true;
      case "brand":
        return this.isRecordLikeType(type.base, seen);
      case "union":
        return type.members.length > 0 && type.members.every((member) => this.isRecordLikeType(member, seen));
      default:
        return false;
    }
  }

  private isEffectValue(value: JsonValue | undefined): boolean {
    return isRecord(value) && this.info.valueTypes.get(value)?.kind === "effect";
  }

  // -------------------------------------------------------------------------
  // Values
  // -------------------------------------------------------------------------

  private value(node: JsonValue | undefined, names: Names, indent: string): Expr {
    const contextual = this.contextual;
    this.contextual = false;
    try {
      return this.valueInner(node, names, indent, contextual);
    } finally {
      this.contextual = false;
    }
  }

  private valueInner(node: JsonValue | undefined, names: Names, indent: string, contextual: boolean): Expr {
    if (!isRecord(node)) throw new Error("Effect TypeScript: missing value node");
    switch (node["kind"]) {
      case "Literal": {
        const value = node["value"];
        if (value === null) return atom("undefined");
        if (typeof value === "number" && value < 0) return { code: JSON.stringify(value), prec: Prec.Unary };
        return this.preserveLiteral(node, contextual, atom(JSON.stringify(value)));
      }
      case "Var": {
        const call = this.info.calls.get(node);
        if (call?.kind === "tagged-constructor") return atom(`${propertyAccess(`${typeName(call.owner)}Constructors`,call.name)}${call.nullary ? "()" : ""}`);
        if (call?.kind === "builtin") return this.builtinFunction(call.name, call.overload, names, contextual);
        if (call?.kind === "arithmetic") {
          const code = ["min", "max"].includes(call.operator) ? `Math.${call.operator}(left, right)` : `left ${call.operator} right`;
          const fnType = this.info.valueTypes.get(node);
          const resultType = fnType?.kind === "function" ? fnType.result : undefined;
          if (call.operator !== "/" && isIntMType(resultType)) {
            this.needsIntCheck = true;
            return atom(`(left: number, right: number) => __formaInt(${code})`);
          }
          return atom(`(left: number, right: number) => ${code}`);
        }
        return atom(this.variable(String(node["name"]), names));
      }
      case "Expr": {
        const keyword = keywordName(node);
        if (keyword !== undefined) return this.preserveLiteral(node, contextual, atom(JSON.stringify(keyword)));
        const source = node["source"];
        if (isRecord(source) && source["kind"] === "Nil") return atom("undefined");
        throw new Error(`Effect TypeScript: unsupported expression value ${JSON.stringify(source)}`);
      }
      case "Record":
        return this.preserveLiteral(node, contextual, atom(this.recordLiteral(node, names, indent)));
      case "Vector": {
        const items = arrayItems(node["items"]);
        // `as const` on the array covers its elements.
        const constArray = !contextual && this.info.literalTargets.has(node) && this.hasLiteralValue(node);
        const item = (element: JsonValue, inner: string): string => {
          this.contextual = contextual || constArray;
          return this.value(element, names, inner).code;
        };
        const inline = `[${items.map((element) => item(element, indent)).join(", ")}]`;
        if (!inline.includes("\n") && indent.length + inline.length <= maxWidth) return this.preserveLiteral(node, contextual, atom(inline));
        const deeper = `${indent}  `;
        return this.preserveLiteral(
          node,
          contextual,
          atom(`[\n${items.map((element) => `${deeper}${item(element, deeper)},`).join("\n")}\n${indent}]`),
        );
      }
      case "List":
        return this.application(node, names, indent, contextual);
      default:
        throw new Error(`Effect TypeScript: unsupported value kind ${String(node["kind"])}`);
    }
  }

  /** A builtin used as a function value becomes an arrow function around its translation. */
  private builtinFunction(name: string, overload: BuiltinEmission, names: Names, contextual: boolean): Expr {
    const scope = names.child();
    const params = overload.params.map((_, index) => scope.bind(`builtin-param:${name}:${index}`, overload.params.length === 1 ? "value" : `arg${index}`));
    const typed = contextual ? params : params.map((param, index) => `${param}: ${this.typeTs(overload.params[index]!)}`);
    const emit: BuiltinEmitContext = {
      use: (module: BuiltinImportName) => this.use(module),
      resultType: () => this.typeTs(overload.result),
      fresh: (preferred) => scope.bind(`builtin:${preferred}`, preferred),
    };
    let body = overload.emit(params.map((param) => atom(param)), emit);
    if (name === "mod") {
      this.needsMod = true;
      body = `__formaMod(${params.join(", ")})`;
    } else if (name === "quot") {
      this.needsQuot = true;
      body = `__formaQuot(${params.join(", ")})`;
    } else if ((name === "count" || name === "empty?") && overload.params[0] && this.isRecordLikeType(overload.params[0])) {
      body = name === "count" ? `Object.keys(${params[0]!}).length` : `Object.keys(${params[0]!}).length === 0`;
    } else if ((name === "includes?" || name === "contains?") && overload.params[0]) {
      const receiverType = resolve(overload.params[0], this.info.env);
      if (receiverType.kind === "array" && (!this.isScalarEqualityType(receiverType.item) || this.mayBeFloat(receiverType.item))) {
        this.use("Equal");
        this.needsEq = true;
        const itemVar = scope.bind("builtin:item", "item");
        body = `${params[0]!}.some((${itemVar}) => __formaEq(${itemVar}, ${params[1]!}))`;
      } else if (this.isRecordLikeType(receiverType)) {
        body = `Object.hasOwn(${params[0]!}, ${params[1]!})`;
      }
    } else if (["abs", "floor", "ceil", "round", "sum"].includes(name) && overload.result.kind === "prim" && overload.result.name === "Int") {
      this.needsIntCheck = true;
      body = `__formaInt(${body})`;
    }
    return { code: `(${typed.join(", ")}) => ${arrowBody(body)}`, prec: Prec.Arrow };
  }

  private variable(name: string, names: Names): string {
    const local = names.lookup(name);
    if (local) return local;
    switch (name) {
      case "nil":
        return "undefined";
      case "true":
      case "false":
        return name;
      case "none":
        this.use("Option");
        return "Option.none()";
      default:
        break;
    }
    if (this.info.layers.has(name)) return typeName(name);
    if (this.info.functions.has(name) || this.info.operations.has(name) || this.info.constants.has(name)) {
      return camelIdentifier(name);
    }
    throw new Error(`Effect TypeScript: unbound name ${name}`);
  }

  private recordLiteral(node: JsonRecord, names: Names, indent: string): string {
    const entries = arrayItems(node["entries"]).filter(isRecord);
    const target = this.info.recordTargets.get(node);
    return objectLiteral(
      entries.map((entry) => (inner: string) => {
        const key = recordKey(entry["key"]);
        if (key === undefined) throw new Error("Effect TypeScript: unsupported record key");
        // Fields of an object literal are contextually typed by the literal's own type.
        const value = entry["value"];
        const code = this.contextualValue(value, names, inner).code;
        const field = target?.kind === "struct" ? target.fields.find(field => field.name === key) : undefined;
        const type = isRecord(value) ? this.info.valueTypes.get(value) : undefined;
        if (field?.optional && type && resolve(type, this.info.env).kind === "option" && !isAssignable(type, field.type, this.info.env)) {
          this.use("Option");
          const param = names.child().bind("optional:field", "option");
          return `...((${param}) => Option.isSome(${param}) ? { ${objectEntry(key, `${param}.value`)} } : {})(${code})`;
        }
        return objectEntry(key, code);
      }),
      indent,
    );
  }

  /** `{...} satisfies T` when TypeScript would otherwise widen the literal's enum and tag fields. */
  private typedLiteral(node: JsonRecord, target: MType | undefined, contextual: boolean, code: string): Expr {
    if (contextual || target?.kind !== "named" || !containsLiterals(target, this.info.env) || !this.hasLiteralValue(node)) {
      return atom(code);
    }
    return { code: `${code} satisfies ${this.typeTs(target)}`, prec: Prec.Relational };
  }

  /**
   * Literal syntax the checker typed against a type with literal types keeps
   * those literals in TypeScript too. Outside a contextually typed position
   * TypeScript would widen `"admin"` to string, so records of a named schema
   * get `satisfies Schema` and other literals get `as const`.
   */
  private preserveLiteral(node: JsonRecord, contextual: boolean, expr: Expr): Expr {
    const target = this.info.literalTargets.get(node);
    if (contextual || !target) return expr;
    if ((node["kind"] === "Record" || node["kind"] === "Vector") && !this.hasLiteralValue(node)) return expr;
    if (node["kind"] === "Record" && target.kind === "named") {
      return { code: `${expr.code} satisfies ${this.typeTs(target)}`, prec: Prec.Relational };
    }
    return { code: `${expr.code} as const`, prec: Prec.Relational };
  }

  /** Whether a record (or the new value of an assoc) holds a value whose type is a literal. */
  private hasLiteralValue(node: JsonValue | undefined): boolean {
    if (!isRecord(node)) return false;
    if (node["kind"] === "Record") return arrayItems(node["entries"]).some((entry) => isRecord(entry) && this.hasLiteralValue(entry["value"]));
    if (node["kind"] === "Vector") return arrayItems(node["items"]).some((item) => this.hasLiteralValue(item));
    const call = this.info.calls.get(node);
    if (call?.kind === "assoc") return this.hasLiteralValue(arrayItems(node["items"])[3]);
    if (call?.kind === "special" && ["if", "cond", "match", "construct", ":"].includes(call.name)) {
      return arrayItems(node["items"]).slice(1).some((item) => this.hasLiteralValue(item));
    }
    if (call?.kind === "construct") return this.hasLiteralValue(arrayItems(node["items"])[1]);
    const type = this.info.valueTypes.get(node);
    return type !== undefined && (type.kind === "literal" || (type.kind === "union" && type.members.some((member) => member.kind === "literal")));
  }

  private application(node: JsonRecord, names: Names, indent: string, contextual: boolean): Expr {
    const call = this.info.calls.get(node);
    const items = arrayItems(node["items"]);
    const args = items.slice(1);
    if (!call) throw new Error(`Effect TypeScript: unchecked application ${JSON.stringify(items[0])}`);
    const operand = (index: number, prec: Prec): string => wrap(this.value(args[index], names, indent), prec);
    switch (call.kind) {
      case "builtin": {
        const scope = names.child();
        const emit: BuiltinEmitContext = {
          use: (module: BuiltinImportName) => this.use(module),
          resultType: () => {
            const type = this.info.valueTypes.get(node);
            if (!type) throw new Error(`Effect TypeScript: ${call.name} has no checked type`);
            return this.typeTs(type);
          },
          fresh: (preferred) => scope.bind(`builtin:${preferred}`, preferred),
        };
        const contextualArgs = call.overload.contextualArgs ?? [];
        const emittedArgs = args.map((item, index) =>
          // Callbacks are contextually typed by the method they are passed to.
          contextualArgs.includes(index) || this.isCallback(item) ? this.contextualValue(item, names, indent) : this.value(item, names, indent),
        );
        if (call.name === "mod") {
          this.needsMod = true;
          return atom(`__formaMod(${emittedArgs.map((arg) => arg.code).join(", ")})`);
        }
        if (call.name === "quot") {
          this.needsQuot = true;
          return atom(`__formaQuot(${emittedArgs.map((arg) => arg.code).join(", ")})`);
        }
        if (call.name === "count" || call.name === "empty?") {
          const receiverType = isRecord(args[0]) ? this.info.valueTypes.get(args[0]) : undefined;
          if (this.isRecordLikeType(receiverType)) {
            const countCode = `Object.keys(${emittedArgs[0]!.code}).length`;
            return call.name === "count" ? atom(countCode) : { code: `${countCode} === 0`, prec: Prec.Equality };
          }
        }
        if (call.name === "includes?" || call.name === "contains?") {
          const receiverType = isRecord(args[0]) ? this.info.valueTypes.get(args[0]) : undefined;
          const resolvedReceiver = receiverType ? resolve(receiverType, this.info.env) : undefined;
          if (resolvedReceiver?.kind === "array" && (!this.isScalarEqualityType(resolvedReceiver.item) || this.mayBeFloat(resolvedReceiver.item))) {
            this.use("Equal");
            this.needsEq = true;
            const itemVar = scope.bind("builtin:item", "item");
            const receiver = wrap(emittedArgs[0]!, Prec.Postfix);
            return atom(`${receiver}.some((${itemVar}) => __formaEq(${itemVar}, ${emittedArgs[1]!.code}))`);
          }
          if (this.isRecordLikeType(receiverType)) {
            return atom(`Object.hasOwn(${emittedArgs[0]!.code}, ${emittedArgs[1]!.code})`);
          }
        }
        let code = call.overload.emit(emittedArgs, emit);
        if (["abs", "floor", "ceil", "round", "sum"].includes(call.name) && call.overload.result.kind === "prim" && call.overload.result.name === "Int") {
          this.needsIntCheck = true;
          return atom(`__formaInt(${code})`);
        }
        return { code, prec: call.overload.prec ?? Prec.Postfix };
      }
      case "arithmetic": {
        const resultType = this.info.valueTypes.get(node);
        const int = call.operator !== "/" && isIntMType(resultType);
        const checked = (code: string, prec: number): Expr => {
          if (!int) return { code, prec };
          this.needsIntCheck = true;
          return atom(`__formaInt(${code})`);
        };
        if (call.operator === "max" || call.operator === "min") {
          return checked(`Math.${call.operator}(${args.map(arg => this.value(arg, names, indent).code).join(", ")})`, Prec.Postfix);
        }
        if (args.length === 1 && call.operator === "-") {
          const negated = operand(0, Prec.Unary);
          return checked(negated.startsWith("-") ? `-(${negated})` : `-${negated}`, Prec.Unary);
        }
        const prec = ["*", "/"].includes(call.operator) ? Prec.Multiplicative : Prec.Additive;
        if (args.length === 0) return atom(call.operator === "*" ? "1" : "0");
        let result: Expr = this.value(args[0], names, indent);
        for (let index = 1; index < args.length; index++) {
          const left = result.prec < prec ? `(${result.code})` : result.code;
          result = checked(`${left} ${call.operator} ${operand(index, prec + 1)}`, prec);
        }
        return result;
      }
      case "equality": {
        const leftType = isRecord(args[0]) ? this.info.valueTypes.get(args[0]) : undefined;
        const rightType = isRecord(args[1]) ? this.info.valueTypes.get(args[1]) : undefined;
        if (!this.isScalarEqualityType(leftType) || !this.isScalarEqualityType(rightType)) {
          this.use("Equal");
          this.needsEq = true;
          const eqCall = `__formaEq(${this.value(args[0], names, indent).code}, ${this.value(args[1], names, indent).code})`;
          return call.operator === "=" ? atom(eqCall) : { code: `!${eqCall}`, prec: Prec.Unary };
        }
        return {
          code: `${operand(0, Prec.Relational)} ${call.operator === "=" ? "===" : "!=="} ${operand(1, Prec.Relational)}`,
          prec: Prec.Equality,
        };
      }
      case "special":
        return this.special(call.name, node, args, names, indent, contextual);
      case "get": {
        const target = operand(0, Prec.Postfix);
        if (call.access === "map") {
          // Record.get only sees own keys, so `constructor` is not found on the prototype.
          this.use("Record");
          return atom(`Record.get(${this.value(args[0], names, indent).code}, ${this.value(args[1], names, indent).code})`);
        }
        const key = recordKey(args[1]) ?? "";
        if (call.access === "optional-field") {
          this.use("Option");
          return atom(`Option.fromUndefinedOr(${propertyAccess(target, key)})`);
        }
        return atom(propertyAccess(target, key));
      }
      case "assoc": {
        const spread: Render = (inner) => `...${this.value(args[0], names, inner).code}`;
        const replacement: Render =
          call.access === "map"
            ? (inner) => `[${this.value(args[1], names, inner).code}]: ${this.value(args[2], names, inner).code}`
            : (inner) => objectEntry(recordKey(args[1]) ?? "", this.contextualValue(args[2], names, inner).code);
        const updated = objectLiteral([spread, replacement], call.access === "class" ? `${indent}  ` : indent);
        const type = this.info.valueTypes.get(node);
        if (call.access === "class") return atom(`new ${type?.kind === "class" ? typeName(type.name) : "Object"}(${updated})`);
        return this.typedLiteral(node, type, contextual, updated);
      }
      case "error":
        return atom(this.newError(call.name, args[0], names, indent));
      case "class":
        return atom(`new ${typeName(call.name)}(${this.contextualValue(args[0], names, indent).code})`);
      case "stream":
        return atom(this.streamCall(node, call.name, args, names, indent));
      case "brand":
        return atom(`${typeName(call.name)}.make(${this.value(args[0], names, indent).code})`);
      case "tagged-constructor":
        return atom(layout(`${propertyAccess(`${typeName(call.owner)}Constructors`,call.name)}`,this.argRenders(args,names),indent));
      case "construct":
        this.contextual = contextual;
        return this.value(args[0], names, indent);
      case "function":
        return atom(layout(camelIdentifier(call.name), this.argRenders(args, names), indent));
      case "operation":
        return atom(this.withContext(node, layout(camelIdentifier(call.name), this.argRenders(args, names), indent)));
      case "service":
        return atom(layout(`${this.serviceVar(call.service)}.${camelIdentifier(call.method)}`, this.argRenders(args, names), indent));
      case "local":
        return atom(layout(names.lookup(call.name) ?? camelIdentifier(call.name), this.argRenders(args, names), indent));
    }
  }

  private special(name: string, node: JsonRecord, args: readonly JsonValue[], names: Names, indent: string, contextual: boolean): Expr {
    // Branches of a conditional share the conditional's contextual type.
    const branch = (index: number, scope: Names = names): Expr => {
      this.contextual = contextual;
      return this.value(args[index], scope, indent);
    };
    switch (name) {
      case "fn": {
        const params = isRecord(args[0]) ? arrayItems(args[0]["items"]) : [];
        const scope = names.child();
        // Without a contextual type TypeScript cannot infer the parameters, so state them.
        const type = this.info.valueTypes.get(node);
        const identifiers = params.map((param, index) => {
          const paramName = isRecord(param) ? String(param["name"]) : "_";
          const identifier = scope.bind(paramName, unusedPrefix(paramName, args[1]));
          const paramType = type?.kind === "function" ? type.params[index] : undefined;
          return !contextual && paramType ? `${identifier}: ${this.typeTs(paramType)}` : identifier;
        });
        const body = this.value(args[1], scope, indent);
        return { code: `(${identifiers.join(", ")}) => ${arrowBody(body.code)}`, prec: Prec.Arrow };
      }
      case "if":
        return {
          code: `${wrap(this.value(args[0], names, indent), Prec.Or)} ? ${wrap(branch(1), Prec.Conditional)} : ${wrap(branch(2), Prec.Conditional)}`,
          prec: Prec.Conditional,
        };
      case "cond": {
        let code: string | undefined;
        for (let index = args.length - 2; index >= 0; index -= 2) {
          const value = wrap(branch(index + 1), Prec.Conditional);
          const condition = args[index];
          if (isElseCondition(condition)) {
            code = value;
          } else {
            code = `${wrap(this.value(condition, names, indent), Prec.Or)} ? ${value} : ${code ?? "undefined"}`;
          }
        }
        return { code: code ?? "undefined", prec: Prec.Conditional };
      }
      case "let": {
        const scope = names.child();
        const lines = this.letBindings(args[0], args[1], scope, "", indent);
        if (lines.length === 0) {
          this.contextual = contextual;
          return this.value(args[1], scope, indent);
        }
        return atom(`(() => { ${lines.join(" ")} return ${this.value(args[1], scope, indent).code}; })()`);
      }
      case "and":
      case "or": {
        if (args.length === 0) return atom(name === "and" ? "true" : "undefined");
        const prec = name === "and" ? Prec.And : Prec.Or;
        return { code: args.map((item) => wrap(this.value(item, names, indent), prec + 1)).join(name === "and" ? " && " : " || "), prec };
      }
      case "str": {
        const parts = args.map((item) => {
          if (isUnitLiteral(item)) return "";
          const text = isRecord(item) && item["kind"] === "Literal" && typeof item["value"] === "string" ? item["value"] : keywordName(item);
          if (text !== undefined) return templateText(text);
          const itemType = isRecord(item) ? this.info.valueTypes.get(item) : undefined;
          const rendered = this.value(item, names, indent);
          if (this.mayBeNullish(itemType)) {
            return `\${${wrap(rendered, Prec.Equality)} ?? ""}`;
          }
          return `\${${rendered.code}}`;
        });
        return atom(`\`${parts.join("")}\``);
      }
      case ":":
        this.contextual = contextual;
        return this.value(args[0], names, indent);
      case "some":
        this.use("Option");
        return atom(`Option.some(${this.value(args[0], names, indent).code})`);
      case "match":
        return this.valueMatch(node, args, names, indent, contextual);
      default:
        throw new Error(`Effect TypeScript: unsupported form ${name} (${JSON.stringify(node["span"])})`);
    }
  }

  private streamCall(node: JsonRecord, name: string, args: readonly JsonValue[], names: Names, indent: string): string {
    this.use("Stream");
    const arg = (index: number): Render => (inner) =>
      (this.isCallback(args[index]) ? this.contextualValue(args[index], names, inner) : this.value(args[index], names, inner)).code;
    switch (name) {
      case "stream-of":
        return layout("Stream.fromIterable", [arg(0)], indent);
      case "stream-range":
        return layout("Stream.range", [arg(0), arg(1)], indent);
      case "stream-map":
        return layout("Stream.map", [arg(0), arg(1)], indent);
      case "stream-filter":
        return layout("Stream.filter", [arg(0), arg(1)], indent);
      case "stream-take":
        return layout("Stream.take", [arg(0), arg(1)], indent);
      case "stream-map-effect":
        return layout(
          "Stream.mapEffect",
          [arg(0), arg(1), ...(args[2] === undefined ? [] : [(inner: string) => `{ concurrency: ${this.value(args[2], names, inner).code} }`])],
          indent,
        );
      case "stream-run-collect":
        return layout("Stream.runCollect", [arg(0)], indent);
      case "stream-run-fold": {
        // The accumulator's type is stated so the first value does not narrow it.
        const success = this.info.valueTypes.get(node);
        const returns = success?.kind === "effect" ? `: ${this.typeTs(success.success)}` : "";
        return layout("Stream.runFold", [arg(0), (inner) => `()${returns} => ${arrowBody(this.contextualValue(args[1], names, inner).code)}`, arg(2)], indent);
      }
      case "stream-run-for-each":
        return layout("Stream.runForEach", [arg(0), arg(1)], indent);
      default:
        throw new Error(`Effect TypeScript: unsupported stream function ${name}`);
    }
  }

  /**
   * `match` in value position: `Option.match` / `Result.match` for those
   * types, and a conditional chain on the tag (which TypeScript narrows) for
   * enums and tagged unions.
   */
  private valueMatch(node: JsonRecord, args: readonly JsonValue[], names: Names, indent: string, contextual: boolean): Expr {
    const shape = this.info.matches.get(node);
    if (!shape) throw new Error("Effect TypeScript: match was not checked");
    const arms: { readonly pattern: ReturnType<typeof parsePattern>; readonly body: JsonValue | undefined }[] = [];
    for (let index = 1; index + 1 < args.length; index += 2) {
      arms.push({ pattern: parsePattern(args[index],shape.kind), body: args[index + 1] });
    }
    const subject = this.value(args[0], names, indent);
    const armFor = (tag: string) => arms.find((arm) => arm.pattern?.tag === tag) ?? arms.find((arm) => arm.pattern?.tag === "_");
    const handler = (tag: string): string => {
      const arm = armFor(tag);
      if (!arm) throw new Error(`Effect TypeScript: match has no arm for ${tag}`);
      const scope = names.child();
      const binding = arm.pattern?.binding;
      const param = binding && binding !== "_" && freeIn(arm.body, binding) ? scope.bind(binding) : "";
      this.contextual = contextual;
      return `(${param}) => ${arrowBody(this.value(arm.body, scope, `${indent}  `).code)}`;
    };
    if (shape.kind === "option" || shape.kind === "result") {
      const isOption = shape.kind === "option";
      this.use(isOption ? "Option" : "Result");
      const entries = isOption
        ? [`onNone: ${handler("none")}`, `onSome: ${handler("some")}`]
        : [`onFailure: ${handler("failure")}`, `onSuccess: ${handler("success")}`];
      const inline = `${isOption ? "Option" : "Result"}.match(${subject.code}, { ${entries.join(", ")} })`;
      if (!inline.includes("\n") && indent.length + inline.length <= maxWidth) return atom(inline);
      return atom(`${isOption ? "Option" : "Result"}.match(${subject.code}, {\n${entries.map((entry) => `${indent}  ${entry},`).join("\n")}\n${indent}})`);
    }

    // Enums and tagged unions: test the tag in arm order; the last arm needs no test.
    const render = (subjectCode: string, scope: Names): string => {
      const discriminant = shape.kind === "tagged" ? propertyAccess(subjectCode, shape.discriminator) : subjectCode;
      const branches: { readonly test: string | undefined; readonly value: string }[] = [];
      for (const arm of arms) {
        const tag = arm.pattern?.tag;
        const armScope = scope.child();
        const binding = arm.pattern?.binding;
        if (binding && binding !== "_") armScope.alias(binding, subjectCode);
        this.contextual = contextual;
        const value = wrap(this.value(arm.body, armScope, indent), Prec.Conditional);
        const literal = shape.kind === "literal" ? (arm.pattern?.value ?? tag) : tag;
        const test = literal === true ? discriminant : literal === false ? `!${discriminant}` : `${discriminant} === ${JSON.stringify(literal)}`;
        branches.push({ test: tag === "_" ? undefined : test, value });
        if (tag === "_") break;
      }
      // The last case needs no test: the checker proved the match exhaustive.
      const last = branches.at(-1);
      if (last) branches[branches.length - 1] = { test: undefined, value: last.value };
      return conditionalChain(branches, indent);
    };
    if (isIdentifierName(subject.code)) return { code: render(subject.code, names), prec: Prec.Conditional };
    const scope = names.child();
    const parameter = scope.bind("match:subject", "matched");
    return atom(`((${parameter}) => ${render(parameter, scope)})(${subject.code})`);
  }

  // -------------------------------------------------------------------------
  // Types
  // -------------------------------------------------------------------------

  private effectTypeTs(effect: EffectType): string {
    this.use("Effect");
    return generic("Effect.Effect", this.typeTs(effect.success), this.errorUnion(effect.errors), this.requirementUnion(effect.requirements));
  }

  private layerTypeTs(info: LayerInfo): string {
    this.use("Layer");
    const provides = info.type.provides.map(typeName).join(" | ") || "never";
    return generic("Layer.Layer", provides, this.errorUnion(info.type.errors), this.requirementUnion(info.type.requirements));
  }

  private errorUnion(errors: Provenance): string {
    const names = [...errors.keys()].map((error) => (isSetVariable(error) ? this.setVariableNames.get(error) ?? "never" : this.errorTypeName(error)));
    return names.length === 0 ? "never" : names.join(" | ");
  }

  private errorTypeName(error: string): string {
    const builtin = builtinErrors.get(error);
    if (builtin) {
      this.use(builtin.split(".")[0] as Module);
      return builtin;
    }
    return typeName(error);
  }

  private requirementUnion(requirements: Provenance): string {
    const services = new Set<string>();
    for (const requirement of requirements.keys()) {
      if (isSetVariable(requirement)) {
        services.add(this.setVariableNames.get(requirement) ?? "never");
      } else if (requirement === "Scope") {
        this.use("Scope");
        services.add("Scope.Scope");
      } else {
        services.add(typeName(requirementService(requirement)));
      }
    }
    return services.size === 0 ? "never" : [...services].sort().join(" | ");
  }

  private typeTs(type: MType): string {
    switch (type.kind) {
      case "prim":
        switch (type.name) {
          case "String":
            return "string";
          case "Int":
          case "Float":
            return "number";
          case "Bool":
            return "boolean";
          case "Unit":
            return "void";
          case "Null":
            return "null";
          case "Json":
            this.use("Schema");
            return "Schema.Json";
          case "Bytes":
            return "Uint8Array";
          case "DateTime":
            return "Date";
          case "Duration":
            this.use("Duration");
            return "Duration.Duration";
          case "Schedule":
            throw new Error("Effect TypeScript: schedules can only be passed to retry and repeat");
        }
        return "never";
      case "never":
        return "never";
      case "unknown":
        throw new Error("Effect TypeScript: cannot generate a type the checker could not resolve");
      case "literal":
        return JSON.stringify(type.value);
      case "named": {
        const base = typeName(type.name);
        if (type.args && type.args.length > 0 && this.schemaTypeParams.has(type.name)) {
          const rendered = type.args.map((a) => (a.kind === "unknown" ? "unknown" : this.typeTs(a)));
          return rendered.every((a) => a === "unknown") ? base : `${base}<${rendered.join(", ")}>`;
        }
        return base;
      }
      case "brand":
      case "class":
        return typeName(type.name);
      case "error":
        return this.errorTypeName(type.name);
      case "struct":
        return type.fields.length === 0
          ? "{}"
          : `{ ${type.fields.map((field) => `readonly ${propertyName(field.name)}${field.optional ? "?" : ""}: ${this.typeTs(field.type)}`).join("; ")} }`;
      case "array":
        return `ReadonlyArray<${this.typeTs(type.item)}>`;
      case "map":
        return type.key && !(type.key.kind === "prim" && type.key.name === "String")
          ? `{ readonly [key in ${this.typeTs(type.key)}]?: ${this.typeTs(type.value)} }`
          : `{ readonly [key: string]: ${this.typeTs(type.value)} }`;
      case "tuple":
        return `readonly [${type.items.map((item) => this.typeTs(item)).join(", ")}]`;
      case "union":
        return type.members
          .map((member) => (member.kind === "function" ? `(${this.typeTs(member)})` : this.typeTs(member)))
          .join(" | ");
      case "intersect":
        return type.members
          .map((member) => (member.kind === "function" || member.kind === "union" ? `(${this.typeTs(member)})` : this.typeTs(member)))
          .join(" & ");
      case "option":
        this.use("Option");
        return `Option.Option<${this.typeTs(type.item)}>`;
      case "result":
        this.use("Result");
        return `Result.Result<${this.typeTs(type.success)}, ${this.typeTs(type.failure)}>`;
      case "effect":
        return this.effectTypeTs(type);
      case "function":
        return `(${type.params.map((param, index) => `arg${index}: ${this.typeTs(param)}`).join(", ")}) => ${this.typeTs(type.result)}`;
      case "ref":
        this.use("Ref");
        return `Ref.Ref<${this.typeTs(type.item)}>`;
      case "fiber":
        this.use("Fiber");
        return generic("Fiber.Fiber", this.typeTs(type.success), this.errorUnion(type.errors));
      case "stream":
        this.use("Stream");
        return generic("Stream.Stream", this.typeTs(type.item), this.errorUnion(type.errors), this.requirementUnion(type.requirements));
      case "layer":
        return this.layerTypeTs({ type: type.layer, contextServices: [] });
      case "match": {
        if (type.arms.length === 0) return "never";
        if (type.arms.length === 1) return this.typeTs(type.arms[0]!.type);
        const paramTs = this.piTypeParams.get(type.param);
        if (!paramTs) {
          return type.arms.map((arm) => this.typeTs(arm.type)).join(" | ");
        }
        let expr = this.typeTs(type.arms[type.arms.length - 1]!.type);
        for (let i = type.arms.length - 2; i >= 0; i--) {
          const arm = type.arms[i]!;
          const armTs = this.typeTs(arm.type);
          if (arm.wildcard) {
            expr = armTs;
          } else {
            expr = `${paramTs} extends ${JSON.stringify(arm.pattern)} ? ${armTs} : ${expr}`;
          }
        }
        return expr;
      }
      case "var":
        return type.numeric ? "number" : this.typeVariables.get(type.id) ?? "never";
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** `Name<A, E, R>`, dropping trailing `never` parameters. */
function generic(name: string, ...params: readonly string[]): string {
  const kept = [...params];
  while (kept.length > 1 && kept.at(-1) === "never") kept.pop();
  return `${name}<${kept.join(", ")}>`;
}

function signatureHead(name: string, params: readonly string[], returns: string,generics=""): string {
  const inline = `export const ${name} = ${generics}(${params.join(", ")}): ${returns} =>`;
  if (inline.length <= maxWidth || params.length === 0) return inline;
  return [`export const ${name} = ${generics}(`, ...params.map((param) => `  ${param},`), `): ${returns} =>`].join("\n");
}

/**
 * Lays out a call: on one line when it fits, hugging a trailing multi-line
 * argument when only the last one breaks, otherwise one argument per line.
 */
function layout(callee: string, args: readonly Render[], indent: string): string {
  const inline = args.map((arg) => arg(indent));
  const oneLine = `${callee}(${inline.join(", ")})`;
  if (!oneLine.includes("\n") && indent.length + oneLine.length <= maxWidth) return oneLine;
  const leading = inline.slice(0, -1);
  const last = inline.at(-1);
  if (
    last !== undefined &&
    leading.every((arg) => !arg.includes("\n")) &&
    last.includes("\n") &&
    indent.length + `${callee}(${[...leading, last.split("\n")[0]].join(", ")}`.length <= maxWidth
  ) {
    return `${callee}(${[...leading, last].join(", ")})`;
  }
  const inner = `${indent}  `;
  return `${callee}(\n${args.map((arg) => `${inner}${arg(inner)},`).join("\n")}\n${indent})`;
}

/** Puts each member of a top-level `Schema.Union([...])` on its own line. */
function breakUnion(expression: string): string {
  const inner = expression.slice("Schema.Union([".length, -"])".length);
  const members: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < inner.length; index++) {
    const char = inner[index];
    if (char === "(" || char === "[" || char === "{") depth++;
    if (char === ")" || char === "]" || char === "}") depth--;
    if (char === '"') {
      index = inner.indexOf('"', index + 1);
      continue;
    }
    if (char === "," && depth === 0) {
      members.push(inner.slice(start, index).trim());
      start = index + 1;
    }
  }
  members.push(inner.slice(start).trim());
  return `Schema.Union([\n${members.map((member) => `  ${member},`).join("\n")}\n])`;
}

/**
 * Text inside a template literal. Every `$` is escaped so adjacent pieces can
 * never form `${`, and carriage returns are escaped because template
 * literals normalize them to newlines.
 */
function templateText(text: string): string {
  return text.replace(/[\\`$\r]/g, (match) => (match === "\r" ? "\\r" : `\\${match}`));
}

/** `{ a, b: c }` on one line when it fits, otherwise one entry per line. */
function objectLiteral(entries: readonly Render[], indent: string): string {
  if (entries.length === 0) return "{}";
  const inline = `{ ${entries.map((entry) => entry(indent)).join(", ")} }`;
  if (!inline.includes("\n") && indent.length + inline.length <= maxWidth - 20) return inline;
  const deeper = `${indent}  `;
  return `{\n${entries.map((entry) => `${deeper}${entry(deeper)},`).join("\n")}\n${indent}}`;
}

/** `key: value`, or the shorthand `key` when the value is the same identifier. */
function objectEntry(key: string, value: string): string {
  return value === key && isIdentifierName(key) ? key : `${propertyName(key)}: ${value}`;
}

/** `a ? x : b ? y : z`, broken one branch per line when it is too long. */
function conditionalChain(branches: readonly { readonly test: string | undefined; readonly value: string }[], indent: string): string {
  const inline = branches.map((branch) => (branch.test === undefined ? branch.value : `${branch.test} ? ${branch.value} : `)).join("");
  if (!inline.includes("\n") && indent.length + inline.length <= maxWidth) return inline;
  let code = "";
  let depth = `${indent}  `;
  branches.forEach((branch, index) => {
    if (branch.test === undefined) {
      code += index === 0 ? branch.value : branch.value;
      return;
    }
    code += `${branch.test}\n${depth}? ${branch.value}\n${depth}: `;
    depth = `${depth}  `;
  });
  return code;
}

function wrap(expr: Expr, prec: Prec): string {
  return expr.prec < prec ? `(${expr.code})` : expr.code;
}

/** `UserRepo` → `userRepo`; `Console` → `consoleService` rather than shadowing the global. */
function bindService(names: Names, service: string): string {
  const name = typeName(service);
  const preferred = camelIdentifier(`${name.charAt(0).toLowerCase()}${name.slice(1)}`);
  return names.bind(`service:${service}`, names.isTaken(preferred) ? `${preferred}Service` : preferred);
}

function configReader(name: string): string {
  switch (name) {
    case "Int":
      return "Int";
    case "Float":
      return "Number";
    case "Bool":
      return "Boolean";
    default:
      return "String";
  }
}

function isFnLiteral(node: JsonValue | undefined): boolean {
  if (!isRecord(node) || node["kind"] !== "List") return false;
  const head = arrayItems(node["items"])[0];
  return isRecord(head) && head["kind"] === "Var" && head["name"] === "fn";
}

function isUnitLiteral(value: JsonValue | undefined): boolean {
  if (!isRecord(value)) return false;
  if (value["kind"] === "Var" && value["name"] === "nil") return true;
  if (value["kind"] === "Literal" && value["value"] === null) return true;
  const source = value["source"];
  return value["kind"] === "Expr" && isRecord(source) && source["kind"] === "Nil";
}

const usageCache = new WeakMap<object, Map<string, boolean>>();

/** A step in a binding sequence: a value, then (optionally) a name it binds. */
interface Step {
  readonly value: JsonValue | undefined;
  readonly binds?: string;
}

/** Whether `name` is referenced by a sequence of bindings before something rebinds it. */
function referencedIn(steps: readonly Step[], name: string): boolean {
  for (const step of steps) {
    if (freeIn(step.value, name)) return true;
    if (step.binds === name) return false;
  }
  return false;
}

function bindingSteps(bindings: readonly JsonValue[]): Step[] {
  return bindings.flatMap((binding) =>
    isRecord(binding) ? [{ value: binding["value"], ...(typeof binding["name"] === "string" ? { binds: binding["name"] } : {}) }] : [],
  );
}

/** `[name value ...]` pairs of a value-level `let`. */
function letSteps(pairs: readonly JsonValue[]): Step[] {
  const steps: Step[] = [];
  for (let index = 0; index + 1 < pairs.length; index += 2) {
    const binding = pairs[index];
    steps.push({ value: pairs[index + 1], ...(isRecord(binding) && binding["kind"] === "Var" ? { binds: String(binding["name"]) } : {}) });
  }
  return steps;
}

/**
 * Whether a Forma name occurs free in a subtree: references under a binder
 * that shadows it (do!/let bindings, fn and layer parameters, catch and
 * match bindings) do not count.
 */
function freeIn(node: JsonValue | undefined, name: string): boolean {
  if (Array.isArray(node)) return node.some((item) => freeIn(item, name));
  if (!isRecord(node)) return false;
  let cached = usageCache.get(node);
  const hit = cached?.get(name);
  if (hit !== undefined) return hit;
  const result = computeFreeIn(node, name);
  if (!cached) usageCache.set(node, (cached = new Map()));
  cached.set(name, result);
  return result;
}

function computeFreeIn(node: JsonRecord, name: string): boolean {
  const patternBinds = (pattern: JsonValue | undefined): boolean => parsePattern(pattern)?.binding === name;
  switch (node["kind"]) {
    case "Var":
      return node["name"] === name;
    case "Do":
    case "Let":
      return referencedIn([...bindingSteps(arrayItems(node["bindings"])), { value: node["body"] ?? null }, { value: node["forms"] ?? null }], name);
    case "Lambda":
      return !stringItems(node["params"]).includes(name) && freeIn(node["body"], name);
    case "Catch":
    case "CatchAll":
      return freeIn(node["body"], name) || (node["binding"] !== name && freeIn(node["handler"], name));
    case "CatchTags":
      return (
        freeIn(node["body"], name) ||
        arrayItems(node["handlers"]).some((handler) => isRecord(handler) && handler["binding"] !== name && freeIn(handler["handler"], name))
      );
    case "Handle":
      return (
        freeIn(node["body"], name) ||
        arrayItems(node["services"]).some(
          (svc) =>
            isRecord(svc) &&
            arrayItems(svc["methods"]).some(
              (m) => isRecord(m) && !stringItems(m["params"]).includes(name) && freeIn(m["body"], name),
            ),
        ) ||
        arrayItems(node["errors"]).some(
          (handler) => isRecord(handler) && handler["binding"] !== name && freeIn(handler["handler"], name),
        )
      );
    case "Match":
      return (
        freeIn(node["value"], name) ||
        arrayItems(node["arms"]).some((arm) => isRecord(arm) && !patternBinds(arm["pattern"]) && freeIn(arm["body"], name))
      );
    case "List": {
      const items = arrayItems(node["items"]);
      const head = items[0];
      const headName = isRecord(head) && head["kind"] === "Var" ? head["name"] : undefined;
      if (headName === "fn") {
        const params = isRecord(items[1]) ? arrayItems(items[1]["items"]) : [];
        return !params.some((param) => isRecord(param) && param["name"] === name) && freeIn(items[2], name);
      }
      if (headName === "let") {
        const pairs = isRecord(items[1]) ? arrayItems(items[1]["items"]) : [];
        return referencedIn([...letSteps(pairs), { value: items[2] ?? null }], name);
      }
      if (headName === "match") {
        if (freeIn(items[1], name)) return true;
        for (let index = 2; index + 1 < items.length; index += 2) {
          if (!patternBinds(items[index]) && freeIn(items[index + 1], name)) return true;
        }
        return false;
      }
      return items.some((item) => freeIn(item, name));
    }
    default:
      return Object.entries(node).some(([key, value]) => key !== "span" && key !== "effect" && freeIn(value, name));
  }
}

/** Unused parameters get a leading underscore so `noUnusedParameters` accepts them. */
function unusedPrefix(name: string, body: JsonValue | undefined): string {
  return freeIn(body, name) ? camelIdentifier(name) : `_${camelIdentifier(name)}`;
}

/** Each constant is emitted after the constants it needs while the module loads. */
function orderConstants(constants: readonly JsonRecord[], dependencies: ReadonlyMap<string, ReadonlySet<string>>): readonly JsonRecord[] {
  const byName = new Map(constants.map((constant) => [String(constant["name"]), constant]));
  const ordered: JsonRecord[] = [];
  const seen = new Set<string>();
  const visit = (constant: JsonRecord): void => {
    const name = String(constant["name"]);
    if (seen.has(name)) return;
    seen.add(name);
    for (const dependency of dependencies.get(name) ?? []) {
      const target = byName.get(dependency);
      if (target) visit(target);
    }
    ordered.push(constant);
  };
  constants.forEach(visit);
  return ordered;
}

function orderLayers(layers: readonly JsonRecord[]): readonly JsonRecord[] {
  const byName = new Map(layers.map((layer) => [String(layer["name"]), layer]));
  const ordered: JsonRecord[] = [];
  const seen = new Set<string>();
  const references = (node: JsonValue | undefined): readonly string[] => {
    if (Array.isArray(node)) return node.flatMap(references);
    if (!isRecord(node)) return [];
    const names = node["kind"] === "LayerRef" && typeof node["name"] === "string" ? [node["name"]] : [];
    return [...names, ...Object.entries(node).flatMap(([key, value]) => (key === "span" ? [] : references(value)))];
  };
  const visit = (layer: JsonRecord): void => {
    const name = String(layer["name"]);
    if (seen.has(name)) return;
    seen.add(name);
    const implementation = layer["implementation"];
    if (isRecord(implementation) && implementation["kind"] === "Compose") {
      for (const reference of references(implementation["layer"])) {
        const target = byName.get(reference);
        if (target) visit(target);
      }
    }
    ordered.push(layer);
  };
  layers.forEach(visit);
  return ordered;
}
