import { camelIdentifier, isIdentifierName, typeName } from "../mechanics/naming.js";
import { formPatternSlots } from "../surface/form.js";
import type { FormDescriptor } from "./FormDescriptor.js";

export interface EffectFacadeOptions {
  /** Override the public function name, e.g. package -> packageDecl. */
  readonly names?: Readonly<Record<string, string>>;
  /** Relative ESM module exporting unary conversions from host values to SDK inputs. */
  readonly inputs?: Readonly<Record<string, { readonly from: string; readonly export: string }>>;
}

// Reserved words need escaping in bindings, but are valid public option keys.
function optionKey(hole: string) {
  const key = camelIdentifier(hole);
  return key === hole + "_" ? hole : key;
}

/** Adapt calling convention only. Construction and validation stay in the SDK. */
export function emitFacade(forms: readonly FormDescriptor[], config: EffectFacadeOptions): string {
  const lines = ['import * as __sdk from "./index.js";', 'export * as schemas from "./_schemas.js";'];
  const aliases = new Map<string, string>();
  const unused = new Set(Object.keys(config.inputs ?? {}));
  const names = new Set(["schemas", "__sdk"]);
  for (const key of Object.keys(config.names ?? {})) {
    if (!forms.some(f => f.name === key)) throw new Error("Unknown facade form " + key);
  }
  for (const form of forms) {
    const id = typeName(form.name);
    const optionsId = id.replace(/_$/, "") + "Options";
    const fn = config.names && Object.hasOwn(config.names, form.name) ? config.names[form.name]! : camelIdentifier(form.name);
    if (!isIdentifierName(fn) || camelIdentifier(fn) !== fn || names.has(fn) || fn.startsWith("__"))
      throw new Error("Invalid or conflicting facade name " + fn + " for " + form.name);
    names.add(fn);
    const slots = formPatternSlots(form.surface!);
    const params: string[] = [], fields: string[] = [], options: string[] = [];
    let required = false;
    let optionsIndex = -1;
    let rest: string | undefined;
    const keys = new Set<string>();
    for (const [i, slot] of slots.entries()) {
      const {hole, kind, optional} = slot;
      const key = camelIdentifier(hole);
      const input = JSON.stringify(key);
      const path = form.name + "." + hole;
      const adapter = config.inputs?.[path];
      let type = `__sdk.${id}.Input[${input}]`;
      const local = key === "options" || key.startsWith("__") ? "__arg" + i : key;
      let value = local;
      if (kind === "option") {
        if (optionsIndex === -1) optionsIndex = params.length;
        if (optionsIndex !== params.length) throw new Error("Expected a single option group in " + form.name);
        const prop = optionKey(hole);
        if (keys.has(prop) || prop === "__proto__") throw new Error("Conflicting facade option " + path);
        keys.add(prop);
        value = "options[" + JSON.stringify(prop) + "]";
      }
      let lowered = value;
      if (adapter) {
        if (kind === "repeated" || !/^\.{1,2}\//.test(adapter.from) || !isIdentifierName(adapter.export))
          throw new Error("Expected a relative unary adapter for a non-repeated slot " + path);
        unused.delete(path);
        const ref = "__convert" + aliases.size;
        aliases.set(ref, `import { ${adapter.export} as ${ref} } from ${JSON.stringify(adapter.from)};`);
        type = `Parameters<typeof ${ref}>[0]`;
        lowered = `${ref}(${value})`;
      }
      if (kind === "option") {
        options.push(`  readonly ${JSON.stringify(optionKey(hole))}${optional ? "?" : ""}: ${type};`);
        required ||= !optional;
      } else if (kind === "repeated") {
        rest = `...${local}: NonNullable<${type}>`;
      } else {
        const trailing = optional && !slots.slice(i + 1).some(s => !s.optional && s.kind !== "repeated");
        params.push(`${local}${trailing ? "?" : ""}: ${type}${optional && !trailing ? " | undefined" : ""}`);
      }
      const entry = input + ": " + lowered;
      fields.push(optional ? `...(${value} === undefined ? {} : { ${entry} })` : entry);
    }
    lines.push("");
    if (options.length) {
      lines.push(`export interface ${optionsId} {`, ...options, "}");
      params.splice(optionsIndex, 0, `options: ${optionsId}${required ? "" : " = {}"}`);
    }
    if (rest) params.push(rest);
    if (form.doc) lines.push("/** " + form.doc.replaceAll("*/", "* /") + " */");
    lines.push(`export function ${fn}(${params.join(", ")}): __sdk.${id}.IR {`,
      `  return __sdk.${id}.make({`, ...fields.map(f => "    " + f + ","), "  });", "}");
  }
  if (unused.size) throw new Error("Unknown facade input " + [...unused].join(", "));
  return [...aliases.values(), ...lines, ""].join("\n");
}
