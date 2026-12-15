import type { KValue } from "../evaluator/types.js";
import { camelIdentifier, typeName } from "../mechanics/naming.js";
import { datum } from "../surface/datum.js";
import { head, name, sym } from "../surface/effect.js";
import type { SExpr } from "../reader/types.js";
import type { FormDescriptor } from "./FormDescriptor.js";
import {
  builderIRCode,
  emitFormExpression,
  projectBuilderIR,
  renderTypeScript,
  targetCode,
} from "./form-emitter.js";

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

function unionLiteralType(u: SExpr): string | undefined {
  if (head(u) !== "Union" || u._tag !== "List") return undefined;
  const members: string[] = [];
  for (const v of u.items.slice(1)) {
    if (v._tag === "Str" || v._tag === "Num" || v._tag === "Bool") {
      members.push(JSON.stringify(v.value));
    } else {
      const symName = name(v);
      if (!symName) return undefined;
      members.push(JSON.stringify(symName.replace(/^:/, "")));
    }
  }
  return members.length > 0 ? members.join(" | ") : undefined;
}

function mapKey(k: SExpr): string {
  return (name(k) ?? (k._tag === "Str" ? k.value : "")).replace(/^:/, "");
}

function formatObject(
  entries: readonly string[],
  isTypePosition: boolean,
  asConst: boolean,
): string {
  return `{ ${entries.join(isTypePosition ? "; " : ", ")} }${!isTypePosition && asConst ? " as const" : ""}`;
}

function irHoleTsType(
  t: SExpr,
  formNames: ReadonlySet<string>,
  returnTypeOverrides?: Readonly<Record<string, string>>,
): string {
  if (head(t) === "Option" && t._tag === "List" && t.items[1]) {
    return `${irHoleTsType(t.items[1], formNames, returnTypeOverrides)} | undefined`;
  }
  if (head(t) === "Declares" || head(t) === "Refers") return "string";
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
    head(t) === "Expr"
  ) {
    return "unknown";
  }
  if (head(t) === "Union") return unionLiteralType(t) ?? "unknown";
  if (head(t) === "List" && t._tag === "List" && t.items[1]) {
    return `readonly (${irHoleTsType(t.items[1], formNames, returnTypeOverrides)})[]`;
  }
  if (head(t) === "Record" && t._tag === "List" && t.items[1]) {
    return `Readonly<Record<string, ${irHoleTsType(t.items[1], formNames, returnTypeOverrides)}>>`;
  }
  if (head(t) === "Map" && t._tag === "List" && t.items[2]) {
    return `Readonly<Record<string, ${irHoleTsType(t.items[2], formNames, returnTypeOverrides)}>>`;
  }
  if (t._tag === "Map") {
    const entries = t.pairs.map(
      ([k, v]) => `readonly ${JSON.stringify(mapKey(k))}: ${irHoleTsType(v, formNames, returnTypeOverrides)}`,
    );
    return `{ ${entries.join("; ")} }`;
  }
  if (symName && formNames.has(symName)) {
    return returnTypeOverrides?.[symName] ?? `${typeName(symName)}IR`;
  }
  return "unknown";
}

function unwrapLetBody(expr: SExpr): SExpr {
  let current = expr;
  while (
    head(current) === "let" &&
    current._tag === "List" &&
    current.items.length >= 3
  ) {
    current = current.items[current.items.length - 1]!;
  }
  return current;
}

function projectIRCode(
  descriptor: FormDescriptor,
  bindings: ReadonlyMap<string, string>,
  formNames: ReadonlySet<string>,
  returnTypeOverrides: Readonly<Record<string, string>> | undefined,
  isTypePosition: boolean,
  asConst: boolean,
): string {
  const spec = descriptor.surface!;
  const body = unwrapLetBody(spec.body);

  const projectExpr = (e: SExpr, fieldKey?: string): string => {
    if (e._tag === "Sym") {
      if (bindings.has(e.name)) return bindings.get(e.name)!;
      if (e.name === "nil") return "undefined";
      if (e.name.startsWith(":")) return JSON.stringify(e.name.slice(1));
      return JSON.stringify(e.name);
    }
    if (e._tag === "Str" || e._tag === "Num" || e._tag === "Bool") {
      return JSON.stringify(e.value);
    }
    if (e._tag === "Vector") {
      if (isTypePosition) {
        return e.items.length === 0
          ? "readonly unknown[]"
          : `readonly [${e.items.map((item) => projectExpr(item)).join(", ")}]`;
      }
      return `[${e.items.map((item) => projectExpr(item)).join(", ")}]`;
    }
    if (e._tag === "Map") {
      const entries = e.pairs.map(([k, v]) => {
        const key = mapKey(k);
        return `${isTypePosition ? "readonly " : ""}${JSON.stringify(key)}: ${projectExpr(v, key)}`;
      });
      return formatObject(entries, isTypePosition, asConst);
    }
    if (e._tag === "List") {
      const op = head(e);
      const args = e.items.slice(1);
      if (op === "or" && args.length === 2) {
        const left = projectExpr(args[0]!);
        const right = projectExpr(args[1]!);
        if (isTypePosition) {
          return right === "undefined"
            ? `${left} | undefined`
            : `NonNullable<${left}> | ${right}`;
        }
        return `(${left} ?? ${right})`;
      }
      if (op === "if" && args.length === 3) {
        const cond = projectExpr(args[0]!);
        const thenVal = projectExpr(args[1]!);
        const elseVal = projectExpr(args[2]!);
        return isTypePosition
          ? `(${thenVal} | ${elseVal})`
          : `(${cond} ? ${thenVal} : ${elseVal})`;
      }
      if (op === "str") {
        if (isTypePosition) return "string";
        return `[${args.map((a) => projectExpr(a)).join(", ")}].join("")`;
      }
      if (op === "list" || op === "vec") {
        if (isTypePosition) {
          return args.length === 0
            ? "readonly unknown[]"
            : `readonly [${args.map((a) => projectExpr(a)).join(", ")}]`;
        }
        return `[${args.map((a) => projectExpr(a)).join(", ")}]`;
      }
      // Fallback for Lisp-lowering helper calls inside a record field:
      // prefer a hole matching the field name or a single bound argument.
      if (fieldKey && bindings.has(fieldKey)) return bindings.get(fieldKey)!;
      if (
        args.length === 1 &&
        args[0]?._tag === "Sym" &&
        bindings.has(args[0].name)
      ) {
        return bindings.get(args[0].name)!;
      }
      return isTypePosition ? "unknown" : "undefined";
    }
    return isTypePosition ? "unknown" : "undefined";
  };

  if (body._tag === "Map") {
    return projectExpr(body);
  }

  // Top-level body is a Lisp helper call (e.g. `(make-policy-ir name description)`):
  // synthesize the IR record from `:ir` type metadata if available, or from holes.
  if (spec.ir?._tag === "Map") {
    const entries = spec.ir.pairs.map(([k, v]) => {
      const key = mapKey(k);
      let val: string;
      if (v._tag === "Str" || v._tag === "Num" || v._tag === "Bool") {
        val = JSON.stringify(v.value);
      } else if (bindings.has(key)) {
        val = bindings.get(key)!;
      } else if (key.endsWith("s") && bindings.has(key.slice(0, -1))) {
        val = bindings.get(key.slice(0, -1))!;
      } else {
        val = isTypePosition
          ? irHoleTsType(v, formNames, returnTypeOverrides)
          : "undefined";
      }
      return `${isTypePosition ? "readonly " : ""}${JSON.stringify(key)}: ${val}`;
    });
    return formatObject(entries, isTypePosition, asConst);
  }

  const fallbackEntries = [
    `${isTypePosition ? "readonly " : ""}"kind": ${JSON.stringify(typeName(descriptor.name))}`,
    ...[...bindings].map(
      ([k, v]) => `${isTypePosition ? "readonly " : ""}${JSON.stringify(k)}: ${v}`,
    ),
  ];
  return formatObject(fallbackEntries, isTypePosition, asConst);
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

function analyzeRepeatedForm(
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

function buildVariantParams(
  mode: "ir" | "emit",
  descriptor: FormDescriptor,
  variantName: string,
  enumHoleName: string | undefined,
  options: GenerateFormBuildersOptions,
  formNames?: ReadonlySet<string>,
  repeatedHole?: string,
) {
  const isIR = mode === "ir";
  const spec = descriptor.surface!;
  const formName = descriptor.name;
  const lookup = (map: Readonly<Record<string, string>> | undefined, hole: string) =>
    map?.[`${formName}.${variantName}.${hole}`] ?? (isIR ? map?.[`${formName}.${hole}`] : undefined);
  // Required type parameters must precede defaulted optional/repeated parameters.
  const holes = [...spec.holes]
    .filter(([n]) => n !== enumHoleName)
    .sort(
      (a, b) =>
        Number(head(a[1]) === "Option" || a[0] === repeatedHole) -
        Number(head(b[1]) === "Option" || b[0] === repeatedHole),
    );
  const allOptionsOptional =
    isIR && holes.every(([hole, t]) => !isHoleInOptionsMap(spec.pattern, hole) || head(t) === "Option");

  const generics: string[] = [];
  const params: string[] = [];
  const fields: string[] = [];
  const bindings = new Map<string, string | KValue>();
  let repeatedParam: string | undefined;

  for (const [hole, t] of holes) {
    const inOptions = isHoleInOptionsMap(spec.pattern, hole);
    const optional = head(t) === "Option";
    const inner = optional && t._tag === "List" ? t.items[1]! : t;
    const local = camelIdentifier(hole);
    const generic = typeName(hole);
    const baseConstraint = isIR
      ? irHoleTsType(inner, formNames!, options.returnTypeOverrides)
      : emitModeHoleType(inner, true);
    if (!baseConstraint) throw new Error(`Unsupported builder hole ${formName}.${hole}`);
    const constraint = lookup(options.typeOverrides, hole) ?? baseConstraint;
    const isRepeatedHole = hole === repeatedHole;
    const isRefers = head(inner) === "Refers" && inner._tag === "List";
    const refersKind = isRefers ? name(inner.items[1]) : undefined;

    generics.push(
      `const ${generic} extends ${constraint}${optional ? " = never" : isRepeatedHole ? " = readonly []" : ""}`,
    );
    const inputOverride = lookup(options.inputTypeOverrides, hole);
    const refersObj = refersKind ? `{ readonly kind: ${JSON.stringify(refersKind)}; readonly name: ${generic} }` : undefined;
    const inputType = inputOverride ?? (refersObj ? (isIR ? `${generic} | ${refersObj}` : refersObj) : generic);

    if (inOptions) {
      fields.push(`readonly ${JSON.stringify(hole)}${optional ? "?" : ""}: (${inputType})${optional ? " | undefined" : ""}`);
    } else if (isRepeatedHole) {
      repeatedParam = `${local}: ${inputType} = [] as unknown as ${inputType}`;
    } else {
      params.push(`${local}${isIR && optional ? "?" : ""}: ${inputType}${isIR && optional ? " | undefined" : ""}`);
    }

    const access = inOptions ? `options${allOptionsOptional ? "?." : ""}[${JSON.stringify(hole)}]` : local;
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
  return { generics, params, bindings };
}

function emitIRFormBuilder(
  descriptor: FormDescriptor,
  descriptors: readonly FormDescriptor[],
  formNames: ReadonlySet<string>,
  options: GenerateFormBuildersOptions,
  lines: string[],
): void {
  const spec = descriptor.surface!;
  const className = typeName(descriptor.name);
  const returnOverride = options.returnTypeOverrides?.[descriptor.name];
  const jsDoc = formatBuilderJsDoc(descriptor, true, validationHookNotes(descriptor));

  const irTypeBindings = new Map(
    [...spec.holes].map(([h, t]) => [h, irHoleTsType(t, formNames, options.returnTypeOverrides)]),
  );
  const irTypeExpr =
    returnOverride ?? projectIRCode(descriptor, irTypeBindings, formNames, options.returnTypeOverrides, true, false);
  lines.push(`export type ${className}IR = ${irTypeExpr};`, "");

  const repeatedInfo = analyzeRepeatedForm(descriptor, descriptors);
  if (repeatedInfo) {
    const childIRType =
      repeatedInfo.childType._tag === "List" && repeatedInfo.childType.items[1]
        ? irHoleTsType(repeatedInfo.childType.items[1], formNames, options.returnTypeOverrides)
        : "unknown";
    const childIsBuilder = Boolean(
      repeatedInfo.childDescriptor && analyzeRepeatedForm(repeatedInfo.childDescriptor, descriptors),
    );
    const childInputType = childIsBuilder ? `${childIRType} | { readonly ir: ${childIRType} }` : childIRType;
    const irBody = projectIRCode(
      descriptor,
      new Map([
        [repeatedInfo.id, "this.name"],
        [repeatedInfo.childHole, childIsBuilder ? `this.children.map((child): ${childIRType} => ("ir" in child ? child.ir : child))` : "this.children"],
      ]),
      formNames,
      options.returnTypeOverrides,
      false,
      !returnOverride,
    );
    emitRepeatedBuilderClass(lines, {
      jsDoc,
      className,
      childConstraint: childInputType,
      childrenType: `(${childInputType})`,
      declaration: repeatedInfo.declaration,
      irGetter: returnOverride
        ? `  get ir(): ${returnOverride} { return (${irBody}) as ${returnOverride}; }`
        : `  get ir() { return ${irBody}; }`,
      factoryJsDoc: jsDoc,
      factoryBody: [
        `  make: <const Name extends string, const Children extends readonly (${childInputType})[] = readonly []>(name: Name, children: Children = [] as unknown as Children) => new ${className}Builder<Name, Children>(name, children),`,
      ],
    });
    return;
  }

  const repeated = spec.pattern.findIndex((p) => name(p) === "...");
  const repeatedHole = repeated >= 0 ? name(spec.pattern[repeated - 1]) : undefined;
  const { enumHole, variants } = resolveEnumVariants(descriptor, false);

  lines.push(...jsDoc, `export const ${className} = {`);
  for (const variant of variants) {
    const variantName = variant
      ? (variant._tag === "Str" ? variant.value : name(variant)?.replace(/^:/, ""))
      : "make";
    if (!variantName) throw new Error(`Builder ${descriptor.name} only supports keyword or string unions`);
    const { generics, params, bindings } = buildVariantParams("ir", descriptor, variantName, enumHole?.[0], options, formNames, repeatedHole);
    if (variant && enumHole) bindings.set(enumHole[0], JSON.stringify(variantName));
    const irBody = projectIRCode(descriptor, bindings as Map<string, string>, formNames, options.returnTypeOverrides, false, !returnOverride);
    lines.push(
      `  ${camelIdentifier(variantName)}: ${generics.length ? `<${generics.join(", ")}>` : ""}(${params.join(", ")})${returnOverride ? `: ${returnOverride}` : ""} => (${irBody})${returnOverride ? ` as ${returnOverride}` : ""},`,
    );
  }
  lines.push("};", "");
}

/** Derive builders from typed holes, direct record projections and emit hooks.
 * Unsupported executable checks/scopes are rejected unless `allowCheckedForms`
 * or `mode: "ir"` is enabled; they are never silently lost.
 */
export function generateFormBuilders(options: GenerateFormBuildersOptions): { readonly code: string } {
  const mode = options.mode ?? "emit";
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
  const lines = [...options.imports, ""];
  if (mode === "ir") {
    const formNames = new Set(options.forms);
    for (const descriptor of descriptors) emitIRFormBuilder(descriptor, descriptors, formNames, options, lines);
    return { code: lines.join("\n") };
  }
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
      continue;
    }
    const { enumHole, variants } = resolveEnumVariants(descriptor, true);
    lines.push(...checkJsDoc, `export const ${className} = {`);
    for (const variant of variants) {
      const variantName = variant ? name(variant)?.replace(/^:/, "") : "make";
      if (!variantName) throw new Error(`Builder ${descriptor.name} only supports keyword unions`);
      const { generics, params, bindings } = buildVariantParams("emit", descriptor, variantName, enumHole?.[0], options);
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
  }
  return { code: lines.join("\n") };
}
