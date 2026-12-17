import { FILE_REF_TYPE } from "../surface/file-hole.js";
import { generateTypeSchemas } from "../mechanics/schema-build.js";
import { camelIdentifier, typeName } from "../mechanics/naming.js";
import { headSym } from "../reader/types.js";
import { parse, toSExprMany } from "../reader/index.js";
import { name } from "../surface/effect.js";
import type { BootstrappedPrelude } from "./bootstrap.js";
import type { FormDescriptor } from "./FormDescriptor.js";
import {
  analyzeRepeatedForm, generateFormBuilders, isHoleInOptionsMap,
  orderedBuilderHoles, resolveEnumVariants, type GenerateFormBuildersOptions,
} from "./form-builders.js";
import { computeActiveTypes } from "./type-to-schema.js";

export interface EffectSdkOptions extends Pick<GenerateFormBuildersOptions, "allowCheckedForms" | "adapters"> {
  readonly prelude: BootstrappedPrelude;
  readonly forms: readonly string[];
}

function wrapper(form: FormDescriptor, descriptors: readonly FormDescriptor[]) {
  const spec = form.surface!;
  const repeated = analyzeRepeatedForm(form, descriptors);
  const { enumHole, variants } = resolveEnumVariants(form, false);
  if (enumHole && (variants.length < 2 || variants.some(v => v && camelIdentifier(
    v._tag === "Str" ? v.value : name(v)?.replace(/^:/, "") ?? "") === "make")))
    throw new Error("Cannot generate an unambiguous make method for " + form.name);
  const repeatIndex = spec.pattern.findIndex(p => name(p) === "...");
  const last = repeatIndex > 0 ? name(spec.pattern[repeatIndex - 1]) : undefined;
  const holes = orderedBuilderHoles(spec, enumHole?.[0], last);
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
  for (const [hole, type] of holes) {
    if (hole === last || isHoleInOptionsMap(spec.pattern, hole)) continue;
    positional(hole, ["Option", "Optional"].includes(headSym(type) ?? ""));
  }
  const options = holes.some(([hole]) => isHoleInOptionsMap(spec.pattern, hole));
  const optionType = options ? ` & NonNullable<Args[${args.length}]>` : "";
  if (options) args.push("input");
  if (last) positional(last, true);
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
const build = (input: Input) => Builder.make(${args.join(", ")})${repeated ? ".ir" : ""};
export const make = (input: Input): IR => decodeSync(build(input));
export const makeEffect = (input: Input) => Effect.flatMap(Effect.try(() => build(input)), decode);
`;
}

/** Emit ordinary ESM modules. No host, filesystem or Forma runtime in generated code. */
export function generateEffectSdk({ prelude, forms, ...options }: EffectSdkOptions): { files: Readonly<Record<string, string>> } {
  if (!forms.length) throw new Error("Select at least one surface form");
  const descriptors = prelude.descriptions.list();
  const sources = prelude.sourceInputs ?? prelude.sources?.map(source => ({ source }));
  if (!sources) throw new Error("Expected a source-backed prelude");
  const files: Record<string, string> = {};
  const selected = [...forms].sort();
  const roots: string[] = [];
  const exports: string[] = [];
  const names = new Set(["index"]);
  const types = new Map<string, import("../reader/types.js").SExpr>();
  for (const key of selected) {
    const form = prelude.descriptions.get(key);
    if (!form?.surface || !form.produces || form.name !== key)
      throw new Error("Expected a surface form with named :ir for " + key);
    const id = typeName(key);
    if (names.has(id.toLowerCase())) throw new Error("Conflicting module name " + id);
    names.add(id.toLowerCase());
    roots.push(form.produces);
    for (const [n, t] of form.surface.types) types.set(n, t);
    files[id + ".ts"] = wrapper(form, descriptors);
    exports.push(`export * as ${id} from "./${id}.js";`);
  }
  const active = computeActiveTypes(types, new Map(), Object.create(null), roots);
  for (const root of roots) if (!active.has(root)) throw new Error("Missing IR type " + root);
  // FileRef is present in the surface type table even without a source declaration.
  // Preserve explicit declarations (and their refinements) verbatim.
  let hasFileRef = false;
  const schemaSources = sources.map(({ source }, i) => {
    const parsed = parse(source);
    if (parsed.errors.length) throw new Error(parsed.errors[0]!.message);
    const declarations = toSExprMany(parsed.redTree).filter(expr =>
      headSym(expr) === "type" && expr._tag === "List" && expr.items[1]?._tag === "Sym" && active.has(expr.items[1].name));
    if (declarations.some(e => e._tag === "List" && name(e.items[1]) === "FileRef")) hasFileRef = true;
    return { sourceId: "types-" + i + ".lisp", source: declarations.map(e => source.slice(e.loc.start, e.loc.end)).join("\n") };
  });
  if (active.has("FileRef") && !hasFileRef) {
    schemaSources.push({ sourceId: "builtin:FileRef", source: `(type FileRef ${FILE_REF_TYPE})` });
  }
  const schemas = generateTypeSchemas(schemaSources);
  if (!schemas.ok) throw new Error(schemas.diagnostics.map(d => d.message).join("\n"));
  const builders = generateFormBuilders({
    ...options, descriptors, sources, forms: selected, mode: "ir", imports: [],
    optionKeyStyle: "camelCase", emitUnifiedConstructors: true, throwOnUnsupported: true,
  });
  if (builders.diagnostics.length) throw new Error(builders.diagnostics.map(d => d.message).join("\n"));
  files["_builders.ts"] = builders.code;
  files["_schemas.ts"] = schemas.files["schema.ts"];
  files["index.ts"] = exports.join("\n") + "\n";
  return { files };
}
