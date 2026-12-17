import { wirePlan } from "./builder-wire.js";
import { CheckedHelperError, emitCheckedHelpers } from "./checked-helper.js";
import { visitFreeSymbols } from "../surface/helpers.js";
import { builderRuntime } from "./builder-runtime.js";
import type { Diagnostic } from "../diagnostic/diagnostic.js";
import type { KValue } from "../evaluator/types.js";
import { camelIdentifier, typeName } from "../mechanics/naming.js";
import type { SExpr } from "../reader/types.js";
import { isFileHole } from "../surface/file-hole.js";
import { optionalType } from "../surface/type-alias.js";
import { datum } from "../surface/datum.js";
import { head, name, sym } from "../surface/effect.js";
import type { FormDescriptor } from "./FormDescriptor.js";
import {
  builderIRCode,
  emitFormExpression,
  projectBuilderIR,
  renderTypeScript,
  targetCode,
} from "./form-emitter.js";
import {
  collectPreludeDefinitions,
  createRecursiveHelperState,
  mapKey,
  projectIRCode,
  unsupportedLoweringDiagnostic,
  UnsupportedLoweringError,
  type FormBuilderLoweringAdapter,
  type FormBuilderLoweringContext,
  type FormBuilderTypeSource,
  type GenericTypeDef,
  type HelperFunctionDef,
  type LoweringTrace,
  type RecursiveHelperEmissionState,
} from "./ir-lowering.js";

export type {
  FormBuilderLoweringAdapter,
  FormBuilderLoweringContext,
  FormBuilderTypeSource,
} from "./ir-lowering.js";

export interface GenerateFormBuildersOptions {
  readonly descriptors: readonly FormDescriptor[];
  readonly forms: readonly string[];
  readonly imports: readonly string[];
  /** Target-specific refinements, e.g. GET payloads use schema field records. */
  readonly typeOverrides?: Readonly<Record<string, string>>;
  readonly inputTypeOverrides?: Readonly<Record<string, string>>;
  readonly typeArguments?: Readonly<Record<string, readonly string[]>>;
  readonly childValueTypes?: Readonly<Record<string, string>>;
  readonly parentValueTypes?: Readonly<Record<string, string>>;
  /**
   * Builder generation mode:
   * - `"emit"` (default): requires `:emit` hooks and generates `{ reference?, ir, value }` builders.
   * - `"ir"`: does not require `:emit` hooks and generates typed IR record builders directly.
   */
  readonly mode?: "emit" | "ir" | undefined;
  /** Experimental IR mode. Compile these pure helpers from checked Core once per module. */
  readonly checkedCoreHelpers?: readonly string[] | undefined;
  /** Experimental IR mode. Check these complete builder bodies with their declared inputs. */
  readonly checkedCoreForms?: readonly string[] | undefined;
  /**
   * Allow forms with `:check`, `:scope`, or computed `(fn ...)` `:type` hooks.
   * Always enabled when `mode === "ir"`. When allowed, generated builders include
   * a JSDoc comment noting which prelude validation hooks apply at elaboration time.
   */
  readonly allowCheckedForms?: boolean | undefined;
  /**
   * In `"ir"` mode, map form names to generated Effect Schema / TypeScript IR types
   * (e.g. `{ policy: "PolicyResource" }`).
   */
  readonly returnTypeOverrides?: Readonly<Record<string, string>> | undefined;
  /**
   * Explicit lowering adapters for prelude or host helper calls in `"ir"` mode
   * (e.g. `{ "expr->rule": { value: ([e], ctx) => `compileRule(${ctx.lower(e!)})`, type: () => "Rule" } }`).
   * Helper calls without an adapter or pure prelude definition are reported as
   * `codegen/unsupported-lowering` diagnostics and their builders are not emitted.
   */
  readonly adapters?: Readonly<Record<string, FormBuilderLoweringAdapter>> | undefined;
  /**
   * Named TypeScript types available in the generated module (for example `typeNames`
   * returned by `generateTypeSchemas`, or a map `{ DestinationAuth: "IR.DestinationAuth" }`).
   * Hole types referencing these names emit the named TypeScript type instead of `unknown`.
   */
  readonly namedTypes?:
    | readonly string[]
    | ReadonlySet<string>
    | Readonly<Record<string, string>>
    | undefined;
  /**
   * Optional Forma prelude sources defining `(type Name ...)` declarations and
   * pure `(define ...)` helper functions. Merged with `sources` when both are provided.
   */
  readonly typeSources?: readonly FormBuilderTypeSource[] | undefined;
  /**
   * Optional Forma prelude sources (e.g. `prelude.sourceInputs`). Supplies both
   * `(type Name ...)` definitions for named type retention and pure `(define ...)`
   * helper functions for automatic TypeScript lowering in `"ir"` mode.
   */
  readonly sources?: readonly FormBuilderTypeSource[] | undefined;
  /**
   * When `true`, throw {@link FormBuilderCodegenError} if any form contains an
   * unsupported lowering expression. When `false` (default), unsupported forms
   * are declined (omitted from `code`), listed in `skippedForms`, and reported
   * in `diagnostics`.
   */
  readonly throwOnUnsupported?: boolean | undefined;
  /**
   * In `"ir"` mode, emit named `export interface <FormName>Options` input contracts
   * alongside generated builder objects.
   */
  readonly emitOptionTypes?: boolean | undefined;
  /**
   * Naming convention for TypeScript options object properties in `"ir"` mode:
   * - `"preserve"` (default): keep authored kebab-case keys (e.g. `"access-when"`).
   * - `"camelCase"`: convert kebab-case keys to camelCase (e.g. `accessWhen`).
   *   Detects and rejects key collisions with a diagnostic.
   */
  readonly optionKeyStyle?: "preserve" | "camelCase" | undefined;
  /**
   * In `"ir"` mode, when a form has an inline literal `(Union ...)` hole that generates
   * variant-specific methods (e.g. `Account.free`, `Account.pro`), also emit a unified
   * `make(variant, ...)` dispatcher method.
   */
  readonly emitUnifiedConstructors?: boolean | undefined;
}

export interface GenerateFormBuildersResult {
  readonly code: string;
  readonly diagnostics: readonly Diagnostic[];
  readonly emittedForms: readonly string[];
  readonly skippedForms: readonly string[];
}

export interface FormBuilderAnalysisEntry {
  readonly form: string;
  readonly supported: boolean;
  readonly hasValidationHooks: boolean;
  readonly validationHooks: readonly string[];
  readonly requiredAdapters: readonly string[];
  readonly usedAdapters: readonly string[];
  readonly usedHelpers: readonly string[];
  readonly diagnostics: readonly Diagnostic[];
}

export interface FormBuildersAnalysisReport {
  readonly forms: readonly FormBuilderAnalysisEntry[];
  readonly supported: readonly string[];
  readonly unsupported: readonly string[];
  readonly diagnostics: readonly Diagnostic[];
  readonly requiredAdapters: readonly string[];
}

export class FormBuilderCodegenError extends Error {
  readonly diagnostics: readonly Diagnostic[];

  constructor(diagnostics: readonly Diagnostic[]) {
    const summary = diagnostics.map((d) => d.message).join("\n");
    super(summary || "Form builder code generation failed.");
    this.name = "FormBuilderCodegenError";
    this.diagnostics = diagnostics;
  }
}

interface TypeResolutionContext {
  readonly formNames: ReadonlySet<string>;
  readonly returnTypeOverrides?: Readonly<Record<string, string>> | undefined;
  readonly namedTypeMap: ReadonlyMap<string, string>;
  readonly typeDefs: ReadonlyMap<string, SExpr>;
  readonly contractTypes?: ReadonlyMap<string, SExpr>;
  readonly genericDefs: ReadonlyMap<string, GenericTypeDef>;
  readonly helperDefs: ReadonlyMap<string, HelperFunctionDef>;
  readonly constantDefs: ReadonlyMap<string, SExpr>;
  readonly recursiveHelpers: ReadonlySet<string>;
}

function buildNamedTypeMap(
  namedTypes: GenerateFormBuildersOptions["namedTypes"],
): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  if (!namedTypes) return map;
  if (Array.isArray(namedTypes) || namedTypes instanceof Set) {
    for (const entry of namedTypes) {
      map.set(entry, entry);
    }
  } else {
    for (const [k, v] of Object.entries(namedTypes)) {
      map.set(k, v);
    }
  }
  return map;
}

function substituteTypeExpr(expr: SExpr, subst: ReadonlyMap<string, SExpr>): SExpr {
  if (expr._tag === "Sym") {
    return subst.get(expr.name) ?? expr;
  }
  if (expr._tag === "List") {
    return { ...expr, items: expr.items.map((item) => substituteTypeExpr(item, subst)) };
  }
  if (expr._tag === "Vector") {
    return { ...expr, items: expr.items.map((item) => substituteTypeExpr(item, subst)) };
  }
  if (expr._tag === "Map") {
    return {
      ...expr,
      pairs: expr.pairs.map(([k, v]) => [k, substituteTypeExpr(v, subst)] as const),
    };
  }
  return expr;
}

function extractListMinLength(items: readonly SExpr[]): number | undefined {
  for (let i = 2; i < items.length - 1; i++) {
    const key = items[i];
    const val = items[i + 1];
    if (key?._tag === "Sym" && key.name === ":min-length" && val?._tag === "Num" && Number.isInteger(val.value)) {
      return val.value;
    }
  }
  return undefined;
}

function formatTupleWithMinLength(elemType: string, minLength: number | undefined): string {
  if (minLength !== undefined && minLength >= 1) {
    const fixedCount = Math.min(minLength, 4);
    const fixed = Array.from({ length: fixedCount }, () => elemType);
    return `readonly [${fixed.join(", ")}, ...(${elemType})[]]`;
  }
  return `readonly (${elemType})[]`;
}

function validationHookNotes(descriptor: FormDescriptor): readonly string[] {
  const opts = descriptor.surface?.options;
  if (!opts) return [];
  const notes: string[] = [];
  if (opts.has(":check")) notes.push(":check");
  if (opts.has(":scope")) {
    const scopeExpr = opts.get(":scope");
    if (scopeExpr?._tag === "Map" && scopeExpr.pairs.length > 0) {
      const keys = scopeExpr.pairs
        .map(([k]) => name(k)?.replace(/^:/, ""))
        .filter((k): k is string => Boolean(k));
      notes.push(keys.length > 0 ? `:scope (${keys.join(", ")})` : ":scope");
    } else {
      notes.push(":scope");
    }
  }
  if (head(opts.get(":type")) === "fn") notes.push("computed :type");
  return notes;
}

function formatBuilderJsDoc(
  descriptor: FormDescriptor,
  includeDoc: boolean,
  notes: readonly string[],
): readonly string[] {
  const escape = (text: string) => text.replace(/\*\//g, "*\\/");
  const bodyLines: string[] = [];
  if (includeDoc && descriptor.doc?.trim()) {
    for (const line of descriptor.doc.trim().split(/\r?\n/)) {
      bodyLines.push(escape(line.trim()));
    }
  }
  if (notes.length > 0) {
    if (bodyLines.length > 0) bodyLines.push("");
    bodyLines.push(
      `@remarks Prelude validation hooks apply at elaboration time: ${notes.join(", ")}.`,
    );
  }
  if (bodyLines.length === 0) return [];
  if (bodyLines.length === 1) return [`/** ${bodyLines[0]} */`];
  return [
    "/**",
    ...bodyLines.map((line) => (line ? ` * ${line}` : " *")),
    " */",
  ];
}

function irHoleTsType(
  t: SExpr,
  ctx: TypeResolutionContext,
  expanding: ReadonlySet<string> = new Set(),
): string {
  if (t._tag === "Str" || t._tag === "Num" || t._tag === "Bool") {
    return JSON.stringify(t.value);
  }
  if (t._tag === "Sym" && t.name.startsWith(":")) {
    return JSON.stringify(t.name.slice(1));
  }
  // A generated builder receives the host-projected reference, never file access.
  if (isFileHole(t) || name(t) === "FileRef") {
    const ref = ctx.contractTypes?.get("FileRef");
    if (!ref || expanding.has("FileRef")) throw new Error("Missing or recursive FileRef contract");
    return irHoleTsType(ref, ctx, new Set([...expanding, "FileRef"]));
  }
  const op = head(t);
  if ((op === "Option" || op === "Optional") && t._tag === "List" && t.items[1]) {
    return `${irHoleTsType(t.items[1], ctx, expanding)} | undefined`;
  }
  if (op === "Nullable" && t._tag === "List" && t.items[1]) {
    return `${irHoleTsType(t.items[1], ctx, expanding)} | null`;
  }
  if (op === "Declares" || op === "Refers" || op === "Id") return "string";
  if (op === "Brand" && t._tag === "List" && t.items[1]) {
    return irHoleTsType(t.items[1], ctx, expanding);
  }
  if ((op === "Union" || op === "Enum") && t._tag === "List") {
    const members = t.items.slice(1).map((v) => {
      if (v._tag === "Str" || v._tag === "Num" || v._tag === "Bool") {
        return JSON.stringify(v.value);
      }
      if (v._tag === "Sym" && v.name.startsWith(":")) {
        return JSON.stringify(v.name.slice(1));
      }
      return irHoleTsType(v, ctx, expanding);
    });
    return members.length > 0 ? members.join(" | ") : "never";
  }
  if ((op === "List" || op === "Vector" || op === "Array") && t._tag === "List" && t.items[1]) {
    const elemType = irHoleTsType(t.items[1], ctx, expanding);
    const minLength = extractListMinLength(t.items);
    return formatTupleWithMinLength(elemType, minLength);
  }
  if (
    (op === "NonEmptyList" || op === "NonEmptyArray" || op === "NonEmptyVector") &&
    t._tag === "List" &&
    t.items[1]
  ) {
    const elemType = irHoleTsType(t.items[1], ctx, expanding);
    return formatTupleWithMinLength(elemType, 1);
  }
  if (op === "Record" && t._tag === "List" && t.items[1]) {
    return `Readonly<Record<string, ${irHoleTsType(t.items[1], ctx, expanding)}>>`;
  }
  if (op === "Map" && t._tag === "List" && t.items[2]) {
    return `Readonly<Record<string, ${irHoleTsType(t.items[2], ctx, expanding)}>>`;
  }
  if (t._tag === "List" && op && ctx.genericDefs.has(op) && !expanding.has(op)) {
    const generic = ctx.genericDefs.get(op)!;
    const args = t.items.slice(1);
    const subst = new Map<string, SExpr>();
    for (let i = 0; i < generic.params.length; i++) {
      if (args[i]) subst.set(generic.params[i]!, args[i]!);
    }
    const nextExpanding = new Set(expanding);
    nextExpanding.add(op);
    return irHoleTsType(substituteTypeExpr(generic.body, subst), ctx, nextExpanding);
  }
  if (t._tag === "Map") {
    // Projection omits nil Option fields. A required property whose value
    // admits undefined would reject a projected child in a parent's input.
    const entries = t.pairs.map(([k, v]) => {
      const optional = optionalType(v, ctx.contractTypes ?? ctx.typeDefs);
      return `readonly ${JSON.stringify(mapKey(k))}${optional ? "?" : ""}: ${irHoleTsType(v, ctx, expanding)}`;
    });
    return `{ ${entries.join("; ")} }`;
  }

  const symName = name(t);
  if (symName === "String" || symName === "Symbol" || symName === "Keyword") return "string";
  if (symName === "Int" || symName === "Float" || symName === "Number") return "number";
  if (symName === "Bool" || symName === "Boolean") return "boolean";
  if (
    symName === "Json" ||
    symName === "Syntax" ||
    symName === "RuntimeExpr" ||
    symName === "Type" ||
    symName === "Any" ||
    op === "Expr"
  ) {
    return "unknown";
  }
  if (symName && ctx.namedTypeMap.has(symName)) {
    return ctx.namedTypeMap.get(symName)!;
  }
  if (symName && ctx.typeDefs.has(symName) && !expanding.has(symName)) {
    const nextExpanding = new Set(expanding);
    nextExpanding.add(symName);
    return irHoleTsType(ctx.typeDefs.get(symName)!, ctx, nextExpanding);
  }
  if (symName && ctx.formNames.has(symName)) {
    return ctx.returnTypeOverrides?.[symName] ?? `${typeName(symName)}IR`;
  }
  return "unknown";
}

function declaredKind(typeExpr: SExpr | undefined): string {
  return typeExpr?._tag === "List" ? (name(typeExpr.items[1]) ?? "") : "";
}

function isHoleInOptionsMap(pattern: readonly SExpr[], hole: string): boolean {
  return pattern.some(
    (p) =>
      p._tag === "Map" &&
      p.pairs[0]?.[1]._tag === "Vector" &&
      p.pairs[0][1].items.some((k) => name(k) === hole),
  );
}

export function formatOptionPropertyName(
  hole: string,
  style: "preserve" | "camelCase" | undefined,
): string {
  return style === "camelCase" ? camelIdentifier(hole) : hole;
}

export function analyzeRepeatedForm(
  descriptor: FormDescriptor,
  descriptors: readonly FormDescriptor[],
) {
  const spec = descriptor.surface;
  if (!spec) return undefined;
  const repeated = spec.pattern.findIndex((p) => name(p) === "...");
  if (repeated < 0 || spec.pattern.length !== 3) return undefined;
  const id = name(spec.pattern[0]);
  const declaredType = id ? spec.holes.get(id) : undefined;
  if (!id || head(declaredType) !== "Declares") return undefined;
  const childHole = name(spec.pattern[repeated - 1])!;
  const childType = spec.holes.get(childHole)!;
  const childName = childType._tag === "List" ? name(childType.items[1]) : undefined;
  return {
    id,
    declaration: declaredKind(declaredType),
    childHole,
    childType,
    childDescriptor: childName ? descriptors.find((d) => d.name === childName) : undefined,
  };
}

function emitRepeatedBuilderClass(
  lines: string[],
  spec: {
    readonly jsDoc: readonly string[];
    readonly className: string;
    readonly childConstraint: string;
    readonly childrenType: string;
    readonly extraCtorParam?: string;
    readonly declaration: string;
    readonly irGetter: string;
    readonly addExtraArg?: string;
    readonly factoryJsDoc?: readonly string[];
    readonly factoryBody: readonly string[];
  },
): void {
  lines.push(
    ...spec.jsDoc,
    `export class ${spec.className}Builder<const Name extends string, const Children extends readonly ${spec.childrenType}[]> {`,
    `  constructor(readonly name: Name, readonly children: Children${spec.extraCtorParam ? `, ${spec.extraCtorParam}` : ""}) {}`,
    `  get reference() { return { kind: ${JSON.stringify(spec.declaration)}, name: this.name } as const; }`,
    spec.irGetter,
    `  add<const Child extends ${spec.childConstraint}>(child: Child) {`,
    `    return new ${spec.className}Builder<Name, readonly [...Children, Child]>(this.name, [...this.children, child] as const${spec.addExtraArg ? `, ${spec.addExtraArg}` : ""});`,
    "  }",
    "}",
    ...(spec.factoryJsDoc ?? []),
    `export const ${spec.className} = {`,
    ...spec.factoryBody,
    "};",
    "",
  );
}

function resolveEnumVariants(descriptor: FormDescriptor, strictSingleUnion: boolean) {
  const enums = [...descriptor.surface!.holes].filter(([, t]) => head(t) === "Union");
  if (strictSingleUnion && enums.length > 1) {
    throw new Error(`Builder ${descriptor.name} supports one literal union hole`);
  }
  const enumHole = enums.length === 1 ? enums[0] : undefined;
  const variants = enumHole && enumHole[1]._tag === "List" ? enumHole[1].items.slice(1) : [undefined];
  return { enumHole, variants };
}

function emitModeHoleType(t: SExpr, forArgConstraint: boolean): string | undefined {
  if (head(t) === "Declares" || name(t) === "String") return "string";
  if (head(t) === "Refers" && (!forArgConstraint || t._tag === "List")) return "string";
  if (name(t) === "Type") return "Schema.Top";
  if (head(t) === "Record") {
    return !forArgConstraint || (t._tag === "List" && name(t.items[1]) === "Type")
      ? "Schema.Struct.Fields"
      : undefined;
  }
  if (head(t) === "List" && t._tag === "List") {
    const itemName = name(t.items[1]);
    if (forArgConstraint) return itemName === "Type" ? "readonly Schema.Top[]" : undefined;
    return `readonly ${itemName === "Type" ? "Schema.Top" : `${typeName(itemName!)}IR`}[]`;
  }
  if (!forArgConstraint && head(t) === "Union" && t._tag === "List") {
    return t.items.slice(1).map((v) => JSON.stringify(name(v)?.replace(/^:/, ""))).join(" | ");
  }
  return undefined;
}

/** Shared calling convention for native builders, SDK wrappers and example replay. */
export function builderLayout(descriptor: FormDescriptor, emit = false) {
  const spec = descriptor.surface!;
  const { enumHole, variants } = resolveEnumVariants(descriptor, emit);
  const index = spec.pattern.findIndex(p => name(p) === "...");
  const repeatedHole = index > 0 ? name(spec.pattern[index - 1]) : undefined;
  const holes = [...spec.holes].filter(([hole]) => hole !== enumHole?.[0]).map(([hole, type]) => ({
    hole, type, optional: head(type) === "Option" || head(type) === "Optional",
    inOptions: isHoleInOptionsMap(spec.pattern, hole), repeated: hole === repeatedHole,
  }));
  // Required generic parameters must precede defaulted parameters.
  holes.sort((a, b) => Number(a.optional || a.repeated) - Number(b.optional || b.repeated));
  const options = holes.filter(h => h.inOptions);
  return { enumHole, variants, repeatedHole, holes, options };
}

function buildVariantParams(
  mode: "ir" | "emit",
  descriptor: FormDescriptor,
  variantName: string,
  layout: ReturnType<typeof builderLayout>,
  options: GenerateFormBuildersOptions,
  typeCtx?: TypeResolutionContext,
) {
  const isIR = mode === "ir";
  const formName = descriptor.name;
  const lookup = (map: Readonly<Record<string, string>> | undefined, hole: string) =>
    map?.[`${formName}.${variantName}.${hole}`] ?? (isIR ? map?.[`${formName}.${hole}`] : undefined);
  const allOptionsOptional = isIR && layout.options.every(h => h.optional);

  const generics: string[] = [];
  const params: string[] = [];
  const fields: string[] = [];
  const namedOptionFields: string[] = [];
  const seenOptionKeys = new Map<string, string>();
  const bindings = new Map<string, string | KValue>();
  let repeatedParam: string | undefined;

  for (const {hole, type: t, inOptions, optional, repeated: isRepeatedHole} of layout.holes) {
    const inner = optional && t._tag === "List" ? t.items[1]! : t;
    const local = camelIdentifier(hole);
    const generic = typeName(hole);
    const baseConstraint = isIR
      ? irHoleTsType(inner, typeCtx!)
      : emitModeHoleType(inner, true);
    if (!baseConstraint) throw new Error(`Unsupported builder hole ${formName}.${hole}`);
    const constraint = lookup(options.typeOverrides, hole) ?? baseConstraint;
    const isRefers = head(inner) === "Refers" && inner._tag === "List";
    const refersKind = isRefers ? name(inner.items[1]) : undefined;

    generics.push(
      `const ${generic} extends ${constraint}${optional ? " = never" : isRepeatedHole ? " = readonly []" : ""}`,
    );
    const inputOverride = lookup(options.inputTypeOverrides, hole);
    const refersObj = refersKind ? `{ readonly kind: ${JSON.stringify(refersKind)}; readonly name: ${generic} }` : undefined;
    const inputType = inputOverride ?? (refersObj ? (isIR ? `${generic} | ${refersObj}` : refersObj) : generic);
    const concreteOptionType =
      inputOverride ??
      (refersKind ? `${constraint} | { readonly kind: ${JSON.stringify(refersKind)}; readonly name: ${constraint} }` : constraint);

    let propName = hole;
    if (inOptions) {
      propName = isIR ? formatOptionPropertyName(hole, options.optionKeyStyle) : hole;
      const existingHole = seenOptionKeys.get(propName);
      if (existingHole !== undefined && existingHole !== hole) {
        throw new UnsupportedLoweringError({
          code: "codegen/unsupported-lowering",
          severity: "error",
          phase: "emit",
          message: `Form "${formName}" option keys "${existingHole}" and "${hole}" collide as "${propName}" under optionKeyStyle "${options.optionKeyStyle}".`,
          details: { form: formName, expression: propName },
        });
      }
      seenOptionKeys.set(propName, hole);
      fields.push(`readonly ${JSON.stringify(propName)}${optional ? "?" : ""}: (${inputType})${optional ? " | undefined" : ""}`);
      namedOptionFields.push(`  readonly ${JSON.stringify(propName)}${optional ? "?" : ""}: ${concreteOptionType}${optional ? " | undefined" : ""};`);
    } else if (isRepeatedHole) {
      repeatedParam = `${local}: ${inputType} = [] as unknown as ${inputType}`;
    } else {
      params.push(`${local}${isIR && optional ? "?" : ""}: ${inputType}${isIR && optional ? " | undefined" : ""}`);
    }

    const access = inOptions ? `options${allOptionsOptional ? "?." : ""}[${JSON.stringify(propName)}]` : local;
    if (isIR) {
      bindings.set(
        hole,
        isRefers && !inputOverride
          ? optional
            ? `(${access} === undefined ? undefined : typeof ${access} === "string" ? ${access} : ${access}.name)`
            : `(typeof ${access} === "string" ? ${access} : ${access}.name)`
          : access,
      );
    } else {
      bindings.set(hole, targetCode(head(inner) === "Refers" ? `${access}${optional ? "?." : "."}name` : access));
    }
  }

  if (fields.length) params.push(`options${allOptionsOptional ? "?" : ""}: { ${fields.join("; ")} }`);
  if (repeatedParam) params.push(repeatedParam);
  return { generics, params, bindings, namedOptionFields, allOptionsOptional };
}

function emitIRFormBuilder(
  descriptor: FormDescriptor,
  descriptors: readonly FormDescriptor[],
  shared: TypeResolutionContext,
  recursiveState: RecursiveHelperEmissionState,
  options: GenerateFormBuildersOptions,
  lines: string[],
  trace?: LoweringTrace,
  collectAllErrors?: boolean,
): void {
  const spec = descriptor.surface!;
  // Use the same alias table as wirePlan, including generic type functions.
  const typeCtx = { ...shared, contractTypes: spec.types };
  const className = typeName(descriptor.name);
  const returnOverride = options.returnTypeOverrides?.[descriptor.name];
  const jsDoc = formatBuilderJsDoc(descriptor, true, validationHookNotes(descriptor));

  const irTypeBindings = new Map(
    [...spec.holes].map(([h, t]) => [h, irHoleTsType(t, typeCtx)]),
  );
  let checkedBody: string | undefined;
  if (options.checkedCoreForms?.includes(descriptor.name)) {
    try {
      if (!spec.holes.size || spec.pattern.some(p => p._tag !== "Sym" || !spec.holes.has(p.name)) ||
          [...spec.holes.values()].some(t => t._tag !== "Sym" || !["Bool", "String"].includes(t.name))) {
        throw Error("expected required positional Bool or String inputs");
      }
      const overridden = [options.typeOverrides, options.inputTypeOverrides].some(map =>
        [...spec.holes.keys()].some(key => map?.[`${descriptor.name}.${key}`] !== undefined ||
          map?.[`${descriptor.name}.make.${key}`] !== undefined));
      if (returnOverride !== undefined || overridden) {
        throw Error("type overrides are unsupported on checked form bodies");
      }
      checkedBody = emitCheckedHelpers({
        name: "@body/" + descriptor.name,
        fixedParams: [...spec.holes].map(([key, type]) => sym(type, key)),
        body: spec.body,
      }, options.adapters, typeCtx.helperDefs, recursiveState, trace?.usedHelpers, spec.holes);
    } catch (error) {
      const detail = error instanceof CheckedHelperError ? error : undefined;
      throw new UnsupportedLoweringError(unsupportedLoweringDiagnostic(descriptor.name,
        detail?.expression ?? spec.body, "checked Core: " + (error instanceof Error ? error.message : String(error)),
        detail?.path));
    }
  }
  function lowerIR(initialBindings: ReadonlyMap<string, string>, isTypePosition = false) {
    if (checkedBody) {
      const args = [...spec.holes.keys()].map(key => initialBindings.get(key)!).join(", ");
      return isTypePosition ? `ReturnType<typeof ${checkedBody}<${args}>>` : `${checkedBody}(${args})`;
    }
    return projectIRCode({
      descriptor, initialBindings, typeBindings: irTypeBindings,
      adapters: options.adapters,
      helperDefs: typeCtx.helperDefs,
      constantDefs: typeCtx.constantDefs,
      recursiveHelpers: typeCtx.recursiveHelpers,
      recursiveState, isTypePosition, asConst: !isTypePosition && !returnOverride,
      trace, collectAllErrors,
    });
  }
  const irTypeExpr = returnOverride ?? lowerIR(irTypeBindings, true);
  const plan = spec.ir && wirePlan(spec.ir, spec.types);
  const planName = `__wire${className}`;
  if (plan) {
    recursiveState.runtime.add("wire");
    lines.push(`const ${planName} = ${JSON.stringify(plan)} as const;`);
  }
  const project = (expr: string) => plan ? `__formaProject(${expr}, ${planName})` : expr;
  const output = plan && !returnOverride ? `__FormaWire<${irTypeExpr}, typeof ${planName}>` : irTypeExpr;
  lines.push(`export type ${className}IR = ${output};`, "");

  const repeatedInfo = analyzeRepeatedForm(descriptor, descriptors);
  if (repeatedInfo) {
    const childIRType =
      repeatedInfo.childType._tag === "List" && repeatedInfo.childType.items[1]
        ? irHoleTsType(repeatedInfo.childType.items[1], typeCtx)
        : "unknown";
    const childIsBuilder = Boolean(
      repeatedInfo.childDescriptor && analyzeRepeatedForm(repeatedInfo.childDescriptor, descriptors),
    );
    // Keep one copy of the child contract across the class, add() and make().
    const childInputType = `__${className}ChildInput`;
    const constraint = childIsBuilder ? `${childIRType} | { readonly ir: ${childIRType} }` : childIRType;
    lines.push(`type ${childInputType} = ${constraint};`, "");
    const irBody = lowerIR(new Map([
      [repeatedInfo.id, "this.name"],
      [repeatedInfo.childHole, childIsBuilder
        ? `this.children.map((child): ${childIRType} => ("ir" in child ? child.ir : child))`
        : "this.children"],
    ]));
    emitRepeatedBuilderClass(lines, {
      jsDoc,
      className,
      childConstraint: childInputType,
      childrenType: `(${childInputType})`,
      declaration: repeatedInfo.declaration,
      irGetter: returnOverride
        ? `  get ir(): ${returnOverride} { return (${project(irBody)}) as ${returnOverride}; }`
        : `  get ir() { return ${project(irBody)}; }`,
      factoryJsDoc: jsDoc,
      factoryBody: [
        `  make: <const Name extends string, const Children extends readonly (${childInputType})[] = readonly []>(name: Name, children: Children = [] as unknown as Children) => new ${className}Builder<Name, Children>(name, children),`,
      ],
    });
    return;
  }

  const layout = builderLayout(descriptor);
  const { enumHole, variants } = layout;

  const methodLines: string[] = [];
  let emittedOptionsInterface = false;
  const variantNames: string[] = [];

  for (const variant of variants) {
    const variantName = variant
      ? (variant._tag === "Str" ? variant.value : name(variant)?.replace(/^:/, ""))
      : "make";
    if (!variantName) throw new Error(`Builder ${descriptor.name} only supports keyword or string unions`);
    variantNames.push(variantName);
    const { generics, params, bindings, namedOptionFields } = buildVariantParams(
      "ir",
      descriptor,
      variantName,
      layout,
      options,
      typeCtx,
    );
    if (options.emitOptionTypes && !emittedOptionsInterface && namedOptionFields.length > 0) {
      lines.push(`export interface ${className}Options {`, ...namedOptionFields, "}", "");
      emittedOptionsInterface = true;
    }
    if (variant && enumHole) bindings.set(enumHole[0], JSON.stringify(variantName));
    const irBody = lowerIR(bindings as Map<string, string>);
    methodLines.push(
      `  ${camelIdentifier(variantName)}: ${generics.length ? `<${generics.join(", ")}>` : ""}(${params.join(", ")})${returnOverride ? `: ${returnOverride}` : ""} => (${project(irBody)})${returnOverride ? ` as ${returnOverride}` : ""},`,
    );
  }

  if (options.emitUnifiedConstructors && enumHole && variantNames.length > 1 && !variantNames.includes("make")) {
    const { generics, params, bindings } = buildVariantParams(
      "ir",
      descriptor,
      "make",
      layout,
      options,
      typeCtx,
    );
    const variantUnion = variantNames.map((v) => JSON.stringify(v)).join(" | ");
    const variantLocal = camelIdentifier(enumHole[0]);
    const variantGeneric = typeName(enumHole[0]);
    const unifiedGenerics = [`const ${variantGeneric} extends ${variantUnion}`, ...generics];
    const unifiedParams = [`${variantLocal}: ${variantGeneric}`, ...params];
    bindings.set(enumHole[0], variantLocal);
    const irBody = lowerIR(bindings as Map<string, string>);
    methodLines.push(
      `  make: <${unifiedGenerics.join(", ")}>(${unifiedParams.join(", ")})${returnOverride ? `: ${returnOverride}` : ""} => (${project(irBody)})${returnOverride ? ` as ${returnOverride}` : ""},`,
    );
  }

  lines.push(...jsDoc, `export const ${className} = {`, ...methodLines, "};", "");
}

function buildTypeResolutionContext(options: GenerateFormBuildersOptions): TypeResolutionContext {
  const formNames = new Set(options.forms);
  for (const id of options.checkedCoreForms ?? []) {
    if (options.mode !== "ir") throw Error("checkedCoreForms requires IR mode");
    if (!formNames.has(id)) throw Error("Unknown checked Core form " + id);
  }
  const namedTypeMap = buildNamedTypeMap(options.namedTypes);
  const allSources = [
    ...(options.typeSources ?? []),
    ...(options.sources ?? []),
  ];
  const { typeDefs, genericDefs, helperDefs, constantDefs, recursiveHelpers } =
    collectPreludeDefinitions(allSources, options.checkedCoreHelpers);
  return {
    formNames,
    returnTypeOverrides: options.returnTypeOverrides,
    namedTypeMap,
    typeDefs,
    genericDefs,
    helperDefs,
    constantDefs,
    recursiveHelpers,
  };
}

/**
 * Inspect builder generation capability across a set of forms without throwing,
 * reporting multiple independent unsupported operations, helper dependency paths,
 * required adapters, and validation hooks per form.
 */
export function analyzeFormBuilders(
  options: Omit<GenerateFormBuildersOptions, "imports"> & { readonly imports?: readonly string[] | undefined },
): FormBuildersAnalysisReport {
  const fullOptions: GenerateFormBuildersOptions = {
    ...options,
    imports: options.imports ?? [],
    mode: options.mode ?? "ir",
  };
  const typeCtx = buildTypeResolutionContext(fullOptions);
  const formEntries: FormBuilderAnalysisEntry[] = [];
  const supported: string[] = [];
  const unsupported: string[] = [];
  const allDiagnostics: Diagnostic[] = [];
  const allRequiredAdapters = new Set<string>();

  for (const formName of fullOptions.forms) {
    const descriptor = fullOptions.descriptors.find((d) => d.name === formName);
    const hooks = descriptor ? validationHookNotes(descriptor) : [];
    if (!descriptor?.surface) {
      const diag: Diagnostic = {
        code: "codegen/unsupported-lowering",
        severity: "error",
        phase: "emit",
        message: `Builder form "${formName}" needs a surface form definition.`,
        details: { form: formName },
      };
      allDiagnostics.push(diag);
      unsupported.push(formName);
      formEntries.push({
        form: formName,
        supported: false,
        hasValidationHooks: hooks.length > 0,
        validationHooks: hooks,
        requiredAdapters: [],
        usedAdapters: [],
        usedHelpers: [],
        diagnostics: [diag],
      });
      continue;
    }

    const trace: LoweringTrace = {
      diagnostics: [],
      requiredAdapters: new Set(),
      usedAdapters: new Set(),
      usedHelpers: new Set(),
    };
    const recursiveState = createRecursiveHelperState();
    const probeLines: string[] = [];
    try {
      emitIRFormBuilder(
        descriptor,
        fullOptions.descriptors,
        typeCtx,
        recursiveState,
        fullOptions,
        probeLines,
        trace,
        true,
      );
    } catch (error) {
      if (error instanceof UnsupportedLoweringError) {
        for (const d of error.diagnostics) {
          if (!trace.diagnostics.some((x) => x.message === d.message)) {
            trace.diagnostics.push(d);
          }
        }
      } else {
        trace.diagnostics.push({
          code: "codegen/unsupported-lowering",
          severity: "error",
          phase: "emit",
          message: error instanceof Error ? error.message : String(error),
          details: { form: formName },
        });
      }
    }

    const isSupported = trace.diagnostics.length === 0;
    if (isSupported) supported.push(formName);
    else unsupported.push(formName);
    for (const d of trace.diagnostics) allDiagnostics.push(d);
    for (const req of trace.requiredAdapters) allRequiredAdapters.add(req);

    formEntries.push({
      form: formName,
      supported: isSupported,
      hasValidationHooks: hooks.length > 0,
      validationHooks: hooks,
      requiredAdapters: [...trace.requiredAdapters].sort(),
      usedAdapters: [...trace.usedAdapters].sort(),
      usedHelpers: [...trace.usedHelpers].sort(),
      diagnostics: trace.diagnostics,
    });
  }

  return {
    forms: formEntries,
    supported,
    unsupported,
    diagnostics: allDiagnostics,
    requiredAdapters: [...allRequiredAdapters].sort(),
  };
}

/** Derive builders from typed holes, direct record projections and emit hooks.
 * Unsupported executable checks/scopes are rejected unless `allowCheckedForms`
 * or `mode: "ir"` is enabled; they are never silently lost.
 */
export function generateFormBuilders(options: GenerateFormBuildersOptions): GenerateFormBuildersResult {
  const mode = options.mode ?? "emit";
  if (mode !== "ir" && options.checkedCoreForms?.length) throw Error("checkedCoreForms requires IR mode");
  if (mode !== "ir" && options.checkedCoreHelpers?.length) throw Error("checkedCoreHelpers requires IR mode");
  const allowChecked = options.allowCheckedForms === true || mode === "ir";
  const descriptors = options.forms.map((n) => {
    const descriptor = options.descriptors.find((d) => d.name === n);
    if (!descriptor?.surface || (mode === "emit" && !descriptor.surface.options.has(":emit"))) {
      throw new Error(
        mode === "emit"
          ? `Builder form ${n} needs a projection and :emit hook`
          : `Builder form ${n} needs a surface form definition`,
      );
    }
    if (
      !allowChecked &&
      ([":check", ":scope"].some((k) => descriptor.surface!.options.has(k)) ||
        head(descriptor.surface!.options.get(":type")) === "fn")
    ) {
      throw new Error(
        `Builder form ${n} has executable checks, scopes, or a computed type; supply a declarative form instead`,
      );
    }
    return descriptor;
  });
  const headerLines = [...options.imports, ""];
  const bodyLines: string[] = [];
  const diagnostics: Diagnostic[] = [];
  const emittedForms: string[] = [];
  const skippedForms: string[] = [];

  if (mode === "ir") {
    const typeCtx = buildTypeResolutionContext(options);
    // A shared helper can be emitted before the form observing its keys.
    // Avoid wrapping ordinary record literals in modules without observers.
    let observeKeys = false;
    visitFreeSymbols([
      ...descriptors.map(d => d.surface!.body),
      ...[...typeCtx.helperDefs.values()].map(helper => helper.body),
      ...typeCtx.constantDefs.values(),
    ], id => { if (id === "keys") observeKeys = true; });
    let recursiveState = createRecursiveHelperState();

    for (const descriptor of descriptors) {
      const formLines: string[] = [];
      // Only commit helper reservations and runtime dependencies for successful forms.
      const next = {
        observeKeys,
        emittedNames: new Map(recursiveState.emittedNames),
        emittedCode: new Map(recursiveState.emittedCode),
        runtime: new Set(recursiveState.runtime),
      };
      try {
        emitIRFormBuilder(descriptor, descriptors, typeCtx, next, options, formLines);
        recursiveState = next;
        bodyLines.push(...formLines);
        emittedForms.push(descriptor.name);
      } catch (error) {
        if (error instanceof UnsupportedLoweringError) {
          diagnostics.push(error.diagnostic);
          skippedForms.push(descriptor.name);
          continue;
        }
        throw error;
      }
    }
    if (options.throwOnUnsupported && diagnostics.length > 0) {
      throw new FormBuilderCodegenError(diagnostics);
    }
    headerLines.push(...builderRuntime(recursiveState.runtime));
    const helperLines =
      recursiveState.emittedCode.size > 0
        ? [...recursiveState.emittedCode.values(), ""]
        : [];
    return {
      code: [...headerLines, ...helperLines, ...bodyLines].join("\n"),
      diagnostics,
      emittedForms,
      skippedForms,
    };
  }

  const lines = headerLines;
  for (const descriptor of descriptors) {
    const spec = descriptor.surface!;
    const notes = allowChecked ? validationHookNotes(descriptor) : [];
    const checkJsDoc = notes.length > 0 ? formatBuilderJsDoc(descriptor, false, notes) : [];
    const repeated = spec.pattern.findIndex((p) => name(p) === "...");
    const className = typeName(descriptor.name);
    const irBindings = new Map<string, KValue>();
    for (const [n, t] of spec.holes) {
      const optional = head(t) === "Option";
      const type = emitModeHoleType(optional && t._tag === "List" ? t.items[1]! : t, false);
      if (!type) throw new Error(`Unsupported builder hole ${descriptor.name}.${n}`);
      irBindings.set(n, targetCode(`${type}${optional ? " | undefined" : ""}`));
    }
    lines.push(
      `export type ${className}IR = ${builderIRCode(projectBuilderIR(descriptor, irBindings)).replace(/\} as const/g, "}")};`,
      "",
    );
    if (repeated >= 0) {
      const repeatedInfo = analyzeRepeatedForm(descriptor, descriptors);
      if (!repeatedInfo?.childDescriptor)
        throw new Error(`Repeated builder ${descriptor.name} supports (form name child ...) with a generated child form`);
      const { id, declaration, childHole, childDescriptor: child } = repeatedInfo;
      const childValueType = options.childValueTypes?.[descriptor.name];
      const parentValueType = options.parentValueTypes?.[descriptor.name];
      if (!childValueType || !parentValueType)
        throw new Error(`Repeated builder ${descriptor.name} needs target value type refinements`);
      const constraint = `{ readonly ir: ${typeName(child.name)}IR; readonly value: ${childValueType} }`;
      const ir = projectBuilderIR(descriptor, new Map<string, KValue>([[id, targetCode("this.name")], [childHole, targetCode("this.children")]]));
      const first = emitFormExpression(
        descriptor,
        projectBuilderIR(descriptor, new Map<string, KValue>([[id, targetCode("name")], [childHole, [targetCode("child.value")]]])),
        options.descriptors,
      );
      if (head(first) !== "ts/method" || first._tag !== "List")
        throw new Error(`Repeated builder ${descriptor.name} must emit a target method call`);
      const append = { ...first, items: [first.items[0]!, sym(first, "this.value"), ...first.items.slice(2)] };
      emitRepeatedBuilderClass(lines, {
        jsDoc: checkJsDoc,
        className,
        childConstraint: constraint,
        childrenType: constraint,
        extraCtorParam: `readonly value: ${parentValueType}`,
        declaration,
        irGetter: `  get ir() { return ${builderIRCode(ir, new Set(["this.children"])).replace(".map(child => child.ir)", ".map((child: Children[number]) => child.ir)")}; }`,
        addExtraArg: renderTypeScript(append),
        factoryBody: [
          `  make: <const Name extends string>(name: Name) => ({`,
          `    reference: { kind: ${JSON.stringify(declaration)}, name } as const,`,
          `    ir: ${builderIRCode(projectBuilderIR(descriptor, new Map([[id, targetCode("name")], [childHole, []]])))},`,
          `    add: <const Child extends ${constraint}>(child: Child) => new ${className}Builder(name, [child] as const, ${renderTypeScript(first)}),`,
          "  }),",
        ],
      });
      emittedForms.push(descriptor.name);
      continue;
    }
    const layout = builderLayout(descriptor, true);
    const { enumHole, variants } = layout;
    lines.push(...checkJsDoc, `export const ${className} = {`);
    for (const variant of variants) {
      const variantName = variant ? name(variant)?.replace(/^:/, "") : "make";
      if (!variantName) throw new Error(`Builder ${descriptor.name} only supports keyword unions`);
      const { generics, params, bindings } = buildVariantParams("emit", descriptor, variantName, layout, options);
      if (variant && enumHole) bindings.set(enumHole[0], datum(variant));
      const ir = projectBuilderIR(descriptor, bindings as Map<string, KValue>);
      let expression = emitFormExpression(descriptor, ir, options.descriptors);
      const typeArguments = options.typeArguments?.[`${descriptor.name}.${variantName}`];
      if (typeArguments && expression._tag === "List" && expression.items[0]) {
        const target = targetCode(`${renderTypeScript(expression.items[0])}<${typeArguments.join(", ")}>`);
        if (target !== null && typeof target === "object" && "_tag" in target && target._tag === "KSExpr") {
          expression = { ...expression, items: [target.expr, ...expression.items.slice(1)] };
        }
      }
      const declarationHole = [...spec.holes].find(([, t]) => head(t) === "Declares");
      const declaration = declaredKind(declarationHole?.[1]);
      lines.push(
        `  ${camelIdentifier(variantName)}: ${generics.length ? `<${generics.join(", ")}>` : ""}(${params.join(", ")}) => ({`,
        ...(declaration && declarationHole
          ? [`    reference: { kind: ${JSON.stringify(declaration)}, name: ${camelIdentifier(declarationHole[0])} } as const,`]
          : []),
        `    ir: ${builderIRCode(ir)},`,
        `    value: ${renderTypeScript(expression)},`,
        "  }),",
      );
    }
    lines.push("};", "");
    emittedForms.push(descriptor.name);
  }
  return {
    code: lines.join("\n"),
    diagnostics,
    emittedForms,
    skippedForms,
  };
}
