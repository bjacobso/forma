import { emitFacade, type EffectFacadeEntry, type EffectFacadeOptions } from "./sdk-facade.js";
import { emitSdkModules, type EffectModuleBinding, type EffectModuleEntry } from "./sdk-modules.js";
export type { EffectModuleBinding, EffectModuleEntry } from "./sdk-modules.js";
export type { EffectFacadeEntry, EffectFacadeOptions, EffectFacadeSlot } from "./sdk-facade.js";
import { formPatternSlots, intrinsicContracts } from "../surface/form.js";
import { emitTypeSchemas } from "../mechanics/schema-build.js";
import { camelIdentifier, typeName } from "../mechanics/naming.js";
import { headSym } from "../reader/types.js";
import { name, list, sym } from "../surface/effect.js";
import { preludeUnits, type BootstrappedPrelude } from "./bootstrap.js";
import type { FormDescriptor } from "./FormDescriptor.js";
import {
  analyzeRepeatedForm, builderLayout, generateFormBuilders, type GenerateFormBuildersOptions,
} from "./form-builders.js";
import { sdkContracts } from "./sdk-contracts.js";
import { computeActiveTypes } from "./type-to-schema.js";
import { presenceChecks } from "./sdk-presence.js";

export interface EffectSdkOptions extends Pick<GenerateFormBuildersOptions, "allowCheckedForms" | "adapters" | "checkedCoreHelpers" | "checkedCoreForms"> {
  readonly prelude: BootstrappedPrelude;
  readonly forms: readonly string[];
  /** Narrow a named record's Json leaf using another prelude schema. */
  readonly jsonContracts?: Readonly<Record<string, string>>;
  /** Additional contracts to include in the shared schema module. */
  readonly schemaRoots?: readonly string[];
  /** Emit a separate functional entry point. The SDK index remains unchanged. */
  readonly facade?: boolean | EffectFacadeOptions;
  /** Project selected facade functions and SDKs into static ESM namespaces. Enables the facade. */
  readonly modules?: Readonly<Record<string, EffectModuleBinding>>;
  /** Validate recursive helper results against a named contract or its fold fields. */
  readonly recursiveResults?: Readonly<Record<string, string>>;
  /** Bind an adapted Expr input (form.hole) to a named contract in the generated schemas. */
  readonly expressionInputs?: Readonly<Record<string, string>>;
  /** Allow explicit undefined at optional keys in shared input contracts only. */
  readonly optionalInputs?: "omitUndefined";
  /** Compile recognized input presence guards. Other :check logic and scope stay in Forma. */
  readonly inputChecks?: "presence";
}

function wrapper(form: FormDescriptor, descriptors: readonly FormDescriptor[], checks: EffectSdkOptions["inputChecks"]) {
  const spec = form.surface!;
  const repeated = analyzeRepeatedForm(form, descriptors);
  const { enumHole, variants, holes, options, repeatedHole } = builderLayout(form);
  if (enumHole && (variants.length < 2 || variants.some(v => v && camelIdentifier(
    v._tag === "Str" ? v.value : name(v)?.replace(/^:/, "") ?? "") === "make")))
    throw new Error("Cannot generate an unambiguous make method for " + form.name);
  const fields: string[] = [];
  const args: string[] = [];
  const keys = new Set<string>();
  for (const hole of spec.holes.keys()) {
    const key = camelIdentifier(hole);
    if (keys.has(key) || key === "__proto__") throw new Error("Conflicting input field " + key);
    keys.add(key);
  }
  function positional(hole: string, optional = false) {
    const key = JSON.stringify(camelIdentifier(hole));
    fields.push(`readonly ${key}${optional ? "?" : ""}: Args[${args.length}]`);
    args.push(`input[${key}]`);
  }
  if (enumHole) positional(enumHole[0]);
  for (const h of holes) if (!h.repeated && !h.inOptions) positional(h.hole, h.optional);
  const optionType = options.length ? ` & NonNullable<Args[${args.length}]>` : "";
  if (options.length) args.push("input");
  if (repeatedHole) positional(repeatedHole, true);
  const guard = checks === "presence" ? presenceChecks(form) : undefined;
  const call = `Builder.make(${args.join(", ")})${repeated ? ".ir" : ""}`;
  return `import { Effect, Schema as S } from "effect";
import { ${typeName(form.name)} as Builder } from "./_builders.js";
import { ${typeName(form.produces!)}Schema as Schema } from "./_schemas.js";

export { Schema };
export type IR = typeof Schema.Type;
type Args = Parameters<typeof Builder.make>;
export type Input = { ${fields.join("; ")} }${optionType};

const strict = { onExcessProperty: "error" } as const;
export const decode = S.decodeUnknownEffect(Schema, strict);
export const decodeSync = S.decodeUnknownSync(Schema, strict);
${guard ? `export const inputChecks = ${JSON.stringify(guard.coverage)} as const;\n` : ""}const build = (input: Input) => ${guard?.code ? `{\n${guard.code}\n  return ${call};\n}` : call};
export const make = (input: Input): IR => decodeSync(build(input));
export const makeEffect = (input: Input) => Effect.flatMap(Effect.try(() => build(input)), decode);
`;
}

/** Emit ordinary ESM modules. No host, filesystem or Forma runtime in generated code. */
export function generateEffectSdk({ prelude, forms, expressionInputs = {}, jsonContracts = {}, schemaRoots = [], modules, facade = !!modules, recursiveResults = {}, optionalInputs, ...options }: EffectSdkOptions): {
  files: Readonly<Record<string, string>>;
  /** In source form name order, empty when no facade was requested. */
  facade: readonly EffectFacadeEntry[];
  /** In source form name order, empty when no module mapping was requested. */
  modules: readonly EffectModuleEntry[];
} {
  if (modules && !facade) throw new Error("SDK modules require the facade. Remove facade: false.");
  if (!forms.length) throw new Error("Select at least one surface form");
  const descriptors = prelude.descriptions.list();
  const sources = preludeUnits(prelude);
  if (!sources.length) throw new Error("Expected a source-backed prelude");
  const files: Record<string, string> = {};
  const selected = [...forms].sort();
  const roots: string[] = [];
  const inputs = new Set<string>();
  const exports: string[] = [];
  const names = new Set(facade ? ["index", "facade"] : ["index"]);
  const types = new Map<string, import("../reader/types.js").SExpr>();
  for (const key of selected) {
    const form = prelude.descriptions.get(key);
    if (!form?.surface || !form.produces || form.name !== key)
      throw new Error("Expected a surface form with named :ir for " + key);
    const id = typeName(key);
    if (names.has(id.toLowerCase())) throw new Error("Conflicting module name " + id);
    names.add(id.toLowerCase());
    roots.push(form.produces);
    for (const {hole, type, optional} of formPatternSlots(form.surface)) {
      const inner = optional && type._tag === "List" ? type.items[1] : type;
      if (inner && headSym(inner) === "Expr") inputs.add(key + "." + hole);
    }
    for (const [n, t] of form.surface.types) types.set(n, t);
    files[id + ".ts"] = wrapper(form, descriptors, options.inputChecks);
    exports.push(`export * as ${id} from "./${id}.js";`);
  }
  const contracts = sdkContracts(sources,types,jsonContracts,recursiveResults);
  roots.push(...schemaRoots,...Object.values(recursiveResults));
  const active = computeActiveTypes(types, new Map(), Object.create(null), roots);
  for (const root of roots) if (!active.has(root)) throw new Error("Missing IR type " + root);
  const missing = new Set(active);
  const units = contracts.units.map(({sourceId, expressions, errors}, i) => {
    if (errors.length) throw new Error(errors[0]!.message);
    const declarations = expressions.filter(e => {
      if (e._tag !== "List" || headSym(e) !== "type" || e.items[1]?._tag !== "Sym") return false;
      missing.delete(e.items[1].name);
      return active.has(e.items[1].name);
    });
    return {sourceId: sourceId ?? "types-" + i + ".lisp", expressions: declarations};
  });
  // Intrinsic contracts have no authored declaration. Reuse their resolved body.
  for (const [id, body] of intrinsicContracts()) {
    if (!missing.has(id)) continue;
    units.push({sourceId: "builtin:" + id, expressions: [list(body, [sym(body, "type"), sym(body, id), body])]});
  }
  const schemas = emitTypeSchemas(units, [], { fieldSelections: contracts.fieldSelections });
  if (!schemas.ok) throw new Error(schemas.diagnostics.map(d => d.message).join("\n"));
  const typeOverrides: Record<string, string> = Object.create(null);
  function inputType(id: string) {
    const exact = 'import("./_schemas.js").' + typeName(id);
    return optionalInputs ? `__FormaInput<${exact}>` : exact;
  }
  for (const [input, contract] of Object.entries(expressionInputs)) {
    if (!inputs.has(input)) throw new Error("Expected a selected Expr hole for " + input);
    if (!active.has(contract)) throw new Error("Expected a reachable schema for " + input + ": " + contract);
    typeOverrides[input] = inputType(contract);
  }
  const builders = generateFormBuilders({
    // Reuse the shared contracts at recursive input sites instead of expanding them to unknown.
    ...(facade || optionalInputs ? { namedTypes: Object.fromEntries([...active].map(id => [id, inputType(id)])) } : {}),
    ...options, typeOverrides, sources: contracts.units, forms: selected, mode: "ir",
    descriptors: Object.keys(jsonContracts).length ? descriptors.map(d => d.surface?.ir && d.produces
      ? {...d,surface:{...d.surface,types,ir:types.get(d.produces) ?? d.surface.ir}} : d) : descriptors,
    imports: contracts.imports, recursiveResultDecoders: contracts.decoders,
    optionKeyStyle: "camelCase", emitUnifiedConstructors: true, throwOnUnsupported: true,
  });
  if (builders.diagnostics.length) throw new Error(builders.diagnostics.map(d => d.message).join("\n"));
  files["_builders.ts"] = (optionalInputs ? inputContract : "") + builders.code;
  files["_schemas.ts"] = schemas.files["schema.ts"];
  files["index.ts"] = exports.join("\n") + "\n";
  if (!facade) return {files, facade:[], modules:[]};
  const {code, entries} = emitFacade(selected.map(key => prelude.descriptions.get(key)!), facade === true ? {} : facade);
  files["facade.ts"] = code;
  if (!modules) return {files, facade:entries, modules:[]};
  const grouped = emitSdkModules(modules, entries, form => prelude.descriptions.get(form));
  return {files:{...files, ...grouped.files}, facade:entries, modules:grouped.entries};
}

// Homomorphic mapping keeps recursive unions, tuples and readonly modifiers.
// An empty object satisfies a string index signature too, but that does not
// make an individual dictionary entry optional.
const inputContract = `type __FormaInput<T> = T extends readonly unknown[] ? {
  [K in keyof T]: __FormaInput<T[K]>
} : T extends object ? {
  [K in keyof T]: __FormaInput<T[K]> | (string extends K ? never : {} extends Pick<T, K> ? undefined : never)
} : T;
`;
