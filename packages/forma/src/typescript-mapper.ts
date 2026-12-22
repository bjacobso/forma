import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { Schema } from "effect";
import { elaborateEffectProgram, generateCheckedEffectTypeScriptModule } from "@forma-language/core/mechanics";
import { parse, toSExprMany } from "@forma-language/core/reader";
import { hashSourceText } from "@forma-language/core/source";
import { createLanguage, type Language } from "@forma-language/host";
import { createWorkspace, prepareDocumentSource } from "./workspace.js";

const name = Schema.NonEmptyString;
const optionsSchema = Schema.Struct({
  contracts: Schema.optionalKey(Schema.Array(Schema.Struct({
    file: name, name, from: name, type: name,
  }))),
  resources: Schema.optionalKey(Schema.Struct({
    suffix: name, preludes: Schema.Array(name), payloads: Schema.optionalKey(Schema.Boolean),
  })),
});
type InlineOptions = typeof optionsSchema.Type;
export type TypeScriptMapperOptions = InlineOptions & { readonly configFile?: string };

async function settings(options: TypeScriptMapperOptions, root: string) {
  const decode = Schema.decodeUnknownSync(optionsSchema, { onExcessProperty: "error" });
  if (!Object.hasOwn(options, "configFile")) return { config: decode(options), base: root, file: undefined };
  const request = Schema.decodeUnknownSync(Schema.Struct({ configFile: name }), { onExcessProperty: "error" })(options);
  const file = resolve(root, request.configFile);
  try {
    return { config: decode(JSON.parse(await readFile(file, "utf8"))), base: dirname(file), file };
  } catch (error) {
    throw new Error(file + ": " + (error instanceof Error ? error.message : String(error)), { cause: error });
  }
}

// TypeScript 7.1 span map tuples. Only opt into hover, definition and
// references. Editing a generated identifier is not a safe source rename.
type Segment = [number, number, number, number, number, number];
const navigation = 1 | 8 | 64;
type Location = { readonly startOffset: number; readonly endOffset: number };
type Problem = { readonly code: string; readonly message: string; readonly span?: Location | undefined };

export interface TypeScriptProjection {
  /** Checked runtime TypeScript. Absent on Forma errors. Never execute the virtual text. */
  readonly code?: string;
  readonly text: string;
  readonly mappings: readonly Segment[];
  readonly diagnostics: readonly { code: number; messageText: string; start: number; length: number }[];
}

function failure(problems: readonly Problem[]): TypeScriptProjection {
  return { text: "export {};\n", mappings: [], diagnostics: problems.map(({ code, message, span }) => ({
    code: 1001, messageText: code + " " + message,
    start: span?.startOffset ?? 0, length: span ? span.endOffset - span.startOffset : 0,
  })) };
}

type Contract = NonNullable<TypeScriptMapperOptions["contracts"]>[number];

function projectProgram(path: string, source: string, contracts: readonly Contract[]): TypeScriptProjection {
  const program = prepareDocumentSource({ path, source }).input.source;
  const checked = elaborateEffectProgram(program, { sourceId: path });
  if (!checked.ok || !checked.program) return failure(checked.diagnostics);

  // The reader retains exact spelling and offsets. The emitter owns naming,
  // section order, helper insertion and wrapping. Never search rendered text.
  const names = new Map<string, Location>();
  for (const form of toSExprMany(parse(program).redTree, path)) {
    if (form._tag !== "List" || form.items[0]?._tag !== "Sym" || form.items[0].name !== "define") continue;
    const symbol = form.items[1];
    if (symbol?._tag === "Sym") names.set(symbol.name, { startOffset: symbol.loc.start, endOffset: symbol.loc.end });
  }
  const mappings: Segment[] = [];
  const exports = new Map<string, string>();
  const identifiers = new Map<string, string>();
  const conflicts: Problem[] = [];
  const { code } = generateCheckedEffectTypeScriptModule(checked.program, {
    onValueExport(name, identifier, offset) {
      const span = names.get(name);
      if (!span) return;
      const earlier = identifiers.get(identifier);
      if (earlier !== undefined) {
        conflicts.push({ code: "mapper/name-collision", span,
          message: `${earlier} and ${name} both emit ${identifier}. Rename one definition.` });
      }
      identifiers.set(identifier, name);
      exports.set(name, identifier);
      mappings.push([offset, identifier.length, span.startOffset, span.endOffset - span.startOffset,
        name === identifier ? 0 : 1, navigation]);
    },
  });
  if (conflicts.length) return failure(conflicts);
  let text = code;
  for (const contract of contracts) {
    const identifier = exports.get(contract.name);
    const span = names.get(contract.name);
    if (!identifier || !span) return failure([{
      code: "mapper/contract", message: "No exported define named " + contract.name + " in " + contract.file,
    }]);
    // Use an isolated expression so the check introduces no top-level names.
    // Map the entire check, including unresolved imports, back to the definition.
    const check = `((_value: import(${JSON.stringify(contract.from)}).${contract.type}) => {})(${identifier});`;
    mappings.push([text.length, check.length, span.startOffset, span.endOffset - span.startOffset, 1, 0]);
    text += check + "\n";
  }
  return { code, text, mappings, diagnostics: [] };
}

// Only wire values leave the compiler. Computed names keep "__proto__" a data
// property even when nested inside a payload. Never splice authored text as JS.
function literal(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return Object.is(value, -0) ? "-0" : String(value);
  if (Array.isArray(value)) return "[" + value.map(literal).join(",") + "]";
  if (typeof value === "object") {
    return "{" + Object.entries(value).map(([key, field]) => "[" + JSON.stringify(key) + "]:" + literal(field)).join(",") + "}";
  }
  throw new Error("Expected a JSON resource payload");
}

async function projectResources(language: Language, path: string, source: string, payloads = false): Promise<TypeScriptProjection> {
  const workspace = await createWorkspace(language, { sources: [{ path, source }] });
  const snapshot = await workspace.check();
  if (!snapshot.ok) return failure(snapshot.diagnostics);
  if (snapshot.hasModules) return failure([{ code: "mapper/modules", message: "Resource files must be self-contained." }]);
  const kinds = new Map<string, Set<string>>();
  for (const symbol of snapshot.symbols) {
    if (symbol.role !== "declaration") continue;
    const keys = kinds.get(symbol.kind) ?? new Set<string>();
    keys.add(symbol.name);
    kinds.set(symbol.kind, keys);
  }
  const rows = [...kinds].map(([kind, keys]) => `  [${JSON.stringify(kind)}]: ${JSON.stringify([...keys])},`);
  const code = [
    "export const keys = {", ...rows, "} as const;",
    "export type ResourceKeys = { [K in keyof typeof keys]: typeof keys[K][number] };",
    ...(payloads ? [
      "export const resources = " + literal(snapshot.declarations.map(d => d.payload)) + " as const;",
      "export type Resource = typeof resources[number];",
    ] : []), "",
  ].join("\n");
  return { code, text: code, mappings: [], diagnostics: [] };
}

/** One project per tsconfig. Resolve files from the project root and imports
 * from the mapped document. Source text always comes from the caller. */
export async function createTypeScriptMapper(options: TypeScriptMapperOptions = {}, root: string = process.cwd()) {
  const { config, base, file } = await settings(options, root);
  const { resources, contracts = [] } = config;
  if (resources && !resources.preludes.length) throw new Error("resources.preludes needs at least one file");
  for (const contract of contracts) {
    if (!/^[a-zA-Z_$][\w$]*$/.test(contract.type)) throw new Error("Expected an exported type identifier");
    if (resources && contract.file.endsWith(resources.suffix)) throw new Error("Contracts require a program file");
  }
  const paths = (resources?.preludes ?? []).map(path => resolve(base, path));
  const watchedFiles = file ? [file, ...paths] : paths;
  const preludes = await Promise.all(paths.map(async id => ({ id, source: await readFile(id, "utf8") })));
  const language = resources ? await createLanguage({ preludes }) : undefined;
  return {
    watchedFiles,
    configIdentity: hashSourceText(JSON.stringify([root, config, preludes, ...(file ? [file] : [])])),
    async project(fileName: string, source: string): Promise<TypeScriptProjection> {
      const path = resolve(root, fileName);
      try {
        if (language && resources && path.endsWith(resources.suffix)) return await projectResources(language, path, source, resources.payloads);
        return projectProgram(path, source, contracts.filter(c => resolve(base, c.file) === path));
      } catch (error) {
        return failure([{ code: "mapper/project", message: error instanceof Error ? error.message : String(error) }]);
      }
    },
    async close() { await language?.close(); },
  };
}
