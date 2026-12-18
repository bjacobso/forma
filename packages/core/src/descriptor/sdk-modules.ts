import { camelIdentifier, isIdentifierName } from "../mechanics/naming.js";
import type { FormDescriptor } from "./FormDescriptor.js";
import { FormBuilderCodegenError } from "./form-builders.js";
import { spanFromLoc } from "./ir-lowering.js";
import type { EffectFacadeEntry } from "./sdk-facade.js";

export interface EffectModuleBinding {
  readonly module: string;
  readonly member: string;
  /** Re-export this form's SDK at the module root. At most one per module. */
  readonly primary?: boolean;
  /** Also expose the SDK as a named child namespace. */
  readonly sdk?: string;
}

export interface EffectModuleEntry extends EffectFacadeEntry, EffectModuleBinding {
  readonly primary: boolean;
  readonly file: string;
}

const primaryNames = new Set(["make", "makeEffect", "decode", "decodeSync", "Schema", "IR", "Input", "inputChecks"]);
const reservedFiles = /^(index|facade|_schemas|_builders|con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** Plan from resolved entries so filenames and facade overrides have exactly one source. */
export function emitSdkModules(
  requested: Readonly<Record<string, EffectModuleBinding>>,
  facade: readonly EffectFacadeEntry[],
  lookup: (form: string) => FormDescriptor | undefined,
) {
  const selected = new Map(facade.map(entry => [entry.form, entry]));
  const entries: EffectModuleEntry[] = [];
  const groups = new Map<string, EffectModuleEntry[]>();
  for (const form of Object.keys(requested).sort()) {
    const invalid = (message: string): never => {
      const spec = lookup(form)?.surface;
      throw new FormBuilderCodegenError([{
        code:"codegen/invalid-sdk-module", severity:"error", phase:"emit",
        message:`modules[${JSON.stringify(form)}]: ${message}`, details:{form},
        span:spanFromLoc((spec?.options.get(":ir") ?? spec?.body)?.loc),
      }]);
    };
    const entry = selected.get(form) ?? invalid("Expected a selected surface form.");
    const binding = requested[form] ?? invalid("Expected a module and member.");
    const {module, member, primary = false, sdk} = binding;
    if (typeof primary !== "boolean") invalid("Expected a boolean primary flag.");
    for (const [key, value] of Object.entries({module, member, ...(sdk !== undefined && {sdk})})) {
      if (typeof value !== "string" || !isIdentifierName(value) || camelIdentifier(value) !== value ||
          value.startsWith("__") || value === "then") {
        invalid(`Invalid or reserved ${key} name ${JSON.stringify(value)}.`);
      }
    }
    const file = `modules/${module}.ts`;
    const group = groups.get(file.toLowerCase()) ?? [];
    if (reservedFiles.test(module) || group[0] && group[0].module !== module) {
      invalid(`Reserved or conflicting module filename ${file}.`);
    }
    if (primary && group.some(e => e.primary)) invalid(`Duplicate primary for ${module}.`);
    for (const key of sdk === undefined ? [member] : [member, sdk]) {
      if (primaryNames.has(key) || member === sdk || group.some(e => e.member === key || e.sdk === key)) {
        invalid(`Reserved or conflicting export ${module}.${key}.`);
      }
    }
    const resolved = {...entry, module, member, primary, file, ...(sdk !== undefined && {sdk})};
    entries.push(resolved);
    group.push(resolved);
    groups.set(file.toLowerCase(), group);
  }

  const files: Record<string,string> = {};
  const index: string[] = [];
  for (const group of groups.values()) {
    const {file, module} = group[0]!;
    index.push(`export * as ${module} from "./${module}.js";`);
    const lines: string[] = [];
    for (const {functionName, member, sdkExport, primary, sdk} of group) {
      lines.push(`export { ${functionName} as ${member} } from "../facade.js";`);
      if (primary) lines.push(`export * from "../${sdkExport}.js";`);
      if (sdk) lines.push(`export * as ${sdk} from "../${sdkExport}.js";`);
    }
    files[file] = lines.join("\n") + "\n";
  }
  files["modules/index.ts"] = index.length ? index.sort().join("\n") + "\n" : "export {};\n";
  return {entries, files};
}
