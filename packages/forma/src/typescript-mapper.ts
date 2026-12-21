import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { encode } from "@jridgewell/sourcemap-codec";
import { Schema } from "effect";
import { indexSymbols } from "@forma-language/core/editor";
import { elaborateEffectProgram, generateCheckedEffectTypeScriptModule } from "@forma-language/core/mechanics";
import { parse, toSExprMany } from "@forma-language/core/reader";
import { hashSourceText } from "@forma-language/core/source";
import { createLanguage, type Language } from "@forma-language/host";
import { createWorkspace, prepareDocumentSource, type WorkspaceSnapshot } from "./workspace.js";
import { planValueRename, type MapperRenameRequest } from "./mapper-rename.js";

const name = Schema.NonEmptyString;
const optionsSchema = Schema.Struct({
  contracts: Schema.optionalKey(Schema.Array(Schema.Struct({
    file: name, name, from: name, type: name,
  }))),
  resources: Schema.optionalKey(Schema.Struct({
    suffix: name, preludes: Schema.Array(name), payloads: Schema.optionalKey(Schema.Boolean),
    sources: Schema.optionalKey(Schema.Array(name)),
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

// TypeScript 7.1 span map tuples. Only opt into hover, (type) definition and
// references. Editing a generated identifier is not a safe source rename.
type Segment = [number, number, number, number, number, number];
const navigation = 1 | 8 | 16 | 64;
type Location = { readonly startOffset: number; readonly endOffset: number };
type Problem = { readonly code: string; readonly message: string; readonly span?: Location | undefined };

export interface TypeScriptProjection {
  /** Checked runtime TypeScript. Absent on Forma errors. Never execute the virtual text. */
  readonly code?: string;
  /** Optional declaration-level map for runtime code. Excludes virtual checks and source contents. */
  readonly sourceMap?: { version: 3; names: string[]; sources: string[]; mappings: string };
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

type Binding = { offset: number; end: number; line: number; column: number };

// Bind each generated line of a value declaration to the authored name.
// Only the emitter knows the extent of a declaration, including wrappers.
function runtimeMap(path: string, code: string, bindings: readonly Binding[]) {
  let start = 0;
  let index = 0;
  const lines = code.split("\n").map((line): [number, number, number, number][] => {
    const end = start + line.length;
    while (bindings[index] && bindings[index]!.end <= start) index++;
    const binding = bindings[index];
    start = end + 1;
    return binding && binding.offset < end ? [[0, 0, binding.line, binding.column]] : [];
  });
  return { version: 3 as const, sources: [path], names: [], mappings: encode(lines) };
}

function projectProgram(path: string, program: string, contracts: readonly Contract[],
  { sourceMap = false, recover = true, references = false }: {
    sourceMap?: boolean; recover?: boolean; references?: boolean;
  } = {}): TypeScriptProjection {
  const checked = elaborateEffectProgram(program, { sourceId: path });
  if (!checked.ok || !checked.program) {
    const failed = failure(checked.diagnostics);
    if (!recover || !checked.diagnostics.length || checked.diagnostics.some(d => d.phase !== "check")) return failed;
    // One editor-only retry. Remove whole failed definitions and their
    // signatures without shifting any UTF-16 offsets. Dependencies must
    // still check independently, and the original errors always win.
    const declarations = toSExprMany(parse(program).redTree, path).flatMap(form => {
      if (form._tag !== "List" || form.items[0]?._tag !== "Sym" || form.items[1]?._tag !== "Sym") return [];
      const head = form.items[0].name;
      return head === "define" || head === ":" ? [{ head, name: form.items[1].name, ...form.loc }] : [];
    });
    const removed = new Set<string>();
    for (const { span } of checked.diagnostics) {
      if (!span) return failed;
      const bad = declarations.find(d => d.head === "define" && d.start <= span.startOffset && d.end >= span.endOffset);
      if (!bad || declarations.some(d => d !== bad && d.head === "define" && d.name === bad.name)) return failed;
      removed.add(bad.name);
    }
    let masked = "";
    for (const { start, end, name } of declarations) {
      if (removed.has(name)) masked += program.slice(masked.length, start) + program.slice(start, end).replace(/[^\r\n]/g, " ");
    }
    masked += program.slice(masked.length);
    const retry = projectProgram(path, masked, contracts.filter(c => !removed.has(c.name)), { recover: false, references });
    return retry.code === undefined ? failed : { ...failed, text: retry.text, mappings: retry.mappings };
  }

  // The reader retains exact spelling and offsets. The emitter owns naming,
  // section order, helper insertion and wrapping. Never search rendered text.
  const names = new Map<string, Location & { line: number; column: number }>();
  const bindings: Binding[] = [];
  const types = new Map<string, Location>();
  for (const form of toSExprMany(parse(program).redTree, path)) {
    if (form._tag !== "List" || form.items[0]?._tag !== "Sym") continue;
    const symbol = form.items[1];
    if (symbol?._tag !== "Sym") continue;
    const head = form.items[0].name;
    const span = { startOffset: symbol.loc.start, endOffset: symbol.loc.end };
    if (head === "define") names.set(symbol.name, { ...span, line: symbol.loc.line - 1, column: symbol.loc.col - 1 });
    if (["type", "class", "error", "service"].includes(head)) types.set(symbol.name, span);
  }
  const mappings: Segment[] = [];
  const exports = new Map<string, string>();
  const identifiers = new Map<string, string>();
  const conflicts: Problem[] = [];
  const { code } = generateCheckedEffectTypeScriptModule(checked.program, {
    onTypeExport(name, identifier, offset) {
      const span = types.get(name);
      if (span) mappings.push([offset, identifier.length, span.startOffset, span.endOffset - span.startOffset,
        name === identifier ? 0 : 1, navigation]);
    },
    onValueExport(name, identifier, offset, end) {
      const span = names.get(name);
      if (!span) return;
      if (sourceMap && end !== undefined) bindings.push({ offset, end, line: span.line, column: span.column });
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
  if (references && exports.size) {
    // Runtime lowering may inline, reorder or duplicate a call. Give each
    // resolved author occurrence exactly one virtual use of the export.
    const index = indexSymbols([{ sourceId: path, source: program }]);
    const values = new Map<string, string>();
    for (const def of index.definitions) {
      const identifier = exports.get(def.name);
      if (identifier && def.scope === "global" && def.span.start === names.get(def.name)?.startOffset) {
        values.set(def.key, identifier);
      }
    }
    for (const { definition, span, name } of index.references) {
      const identifier = definition && values.get(definition);
      if (!identifier || program.slice(span.start, span.end) !== name) continue;
      text += "void ";
      mappings.push([text.length, identifier.length, span.start, span.end - span.start,
        identifier === name ? 0 : 1, navigation]);
      text += identifier + ";\n";
    }
  }
  return { code, text, mappings, diagnostics: [],
    ...(bindings.length ? { sourceMap: runtimeMap(path, code, bindings) } : {}) };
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

async function readSources(files: readonly string[], base: string) {
  const paths = files.map(file => resolve(base, file));
  if (new Set(paths).size !== paths.length) throw new Error("Duplicate path in resources.sources");
  return Promise.all(paths.map(async path => {
    try {
      return { path, source: await readFile(path, "utf8") };
    } catch (error) {
      // Keep a deleted sibling watched so restoring it can repair the project.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return { path };
    }
  }));
}

function resourceChecks(language: Language, documents: Awaited<ReturnType<typeof readSources>>) {
  const members = new Map(documents.map(doc => [doc.path, doc.source]));
  let saved: Promise<WorkspaceSnapshot> | undefined;
  async function check(path: string, source: string) {
    const sources = members.has(path) ? documents.map(doc => doc.path === path ? { path, source } : doc) : [{ path, source }];
    const workspace = await createWorkspace(language, { sources });
    return workspace.check();
  }
  return (path: string, source: string) => {
    // One immutable check for all on-disk members. A transform only knows
    // its own editor buffer. Never leak that overlay into another request.
    if (members.get(path) === source) return saved ??= check(path, source);
    return check(path, source);
  };
}

function projectResources(snapshot: WorkspaceSnapshot, path: string, payloads = false): TypeScriptProjection {
  if (!snapshot.ok) {
    // TypeScript diagnostics are relative to the current buffer. A sibling's
    // offsets could be outside it, or worse point at unrelated source text.
    const local = snapshot.diagnostics.filter(d => !d.span?.sourceId || d.span.sourceId === path);
    if (local.length) return failure(local);
    return failure(snapshot.diagnostics.map(({ code, message, span }) => ({
      code, message: `${span?.sourceId}:${span?.startLine}:${span?.startColumn} ${message}`,
    })));
  }
  if (snapshot.hasModules) return failure([{ code: "mapper/modules", message: "Resource files must be self-contained." }]);
  const kinds = new Map<string, Map<string, Location>>();
  for (const symbol of snapshot.symbols) {
    if (symbol.role !== "declaration" || symbol.path !== path) continue;
    const keys = kinds.get(symbol.kind) ?? new Map<string, Location>();
    keys.set(symbol.name, symbol);
    kinds.set(symbol.kind, keys);
  }
  const mappings: Segment[] = [];
  let header = "export const keys = {\n";
  for (const [kind, keys] of kinds) {
    const property = `[${JSON.stringify(kind)}]`;
    // A group only has an unambiguous definition when it has one member.
    if (keys.size === 1) {
      const [only] = keys.values();
      mappings.push([header.length + 2, property.length, only!.startOffset, only!.endOffset - only!.startOffset, 1, 8 | 16 | 64]);
    }
    header += `  ${property}: [`;
    let separator = "";
    for (const [key, span] of keys) {
      header += separator;
      const token = JSON.stringify(key);
      mappings.push([header.length, token.length, span.startOffset, span.endOffset - span.startOffset, 1, navigation]);
      header += token;
      separator = ",";
    }
    header += "],\n";
  }
  const code = [
    header + "} as const;",
    "export type ResourceKeys = { [K in keyof typeof keys]: typeof keys[K][number] };",
    ...(payloads ? [
      "export const resources = " + literal(snapshot.declarations.filter(d => d.provenance.path === path).map(d => d.payload)) + " as const;",
      "export type Resource = typeof resources[number];",
    ] : []), "",
  ].join("\n");
  return { code, text: code, mappings, diagnostics: [] };
}

/** One immutable project per tsconfig revision. The active document's text
 * comes from the caller. Reopen when a watched input changes. */
export async function createTypeScriptMapper(options: TypeScriptMapperOptions = {}, root: string = process.cwd(),
  { references = false }: { readonly references?: boolean } = {}) {
  const { config, base, file } = await settings(options, root);
  const { resources, contracts = [] } = config;
  if (resources && !resources.preludes.length) throw new Error("resources.preludes needs at least one file");
  const documents = await readSources(resources?.sources ?? [], base);
  const members = new Set(documents.map(doc => doc.path));
  const isResource = (path: string) => resources && (path.endsWith(resources.suffix) || members.has(path));
  for (const contract of contracts) {
    if (!/^[a-zA-Z_$][\w$]*$/.test(contract.type)) throw new Error("Expected an exported type identifier");
    if (isResource(resolve(base, contract.file))) throw new Error("Contracts require a program file");
  }
  const paths = (resources?.preludes ?? []).map(path => resolve(base, path));
  const settingsFiles = file ? [file] : [];
  const catalogFiles = [...settingsFiles, ...paths];
  const watchedFiles = [...catalogFiles, ...members];
  const preludes = await Promise.all(paths.map(async id => ({ id, source: await readFile(id, "utf8") })));
  const language = resources ? await createLanguage({ preludes }) : undefined;
  const check = language && resourceChecks(language, documents);
  return {
    watchedFiles,
    /** External inputs to a single transform. The host watches the active file itself. */
    watchedFilesFor(fileName: string) {
      const path = resolve(root, fileName);
      const inputs = members.has(path) ? watchedFiles : isResource(path) ? catalogFiles : settingsFiles;
      return inputs.filter(input => input !== path);
    },
    planRename(request: MapperRenameRequest) {
      const path = resolve(root, request.fileName);
      if (isResource(path)) throw new Error("Use workspace renameAt for catalogs");
      const applicable = contracts.filter(c => resolve(base, c.file) === path);
      const { input } = prepareDocumentSource({ path, source: request.source });
      return planValueRename(root, path, input.source, request,
        source => projectProgram(path, source, applicable, { recover: false }));
    },
    configIdentity: hashSourceText(JSON.stringify([root, config, preludes, ...(file ? [file] : []), ...documents])),
    async project(fileName: string, source: string, options?: { readonly sourceMap?: boolean }): Promise<TypeScriptProjection> {
      const path = resolve(root, fileName);
      try {
        if (check && isResource(path)) return projectResources(await check(path, source), path, resources?.payloads);
        return projectProgram(path, prepareDocumentSource({ path, source }).input.source,
          contracts.filter(c => resolve(base, c.file) === path), { sourceMap: options?.sourceMap === true, references });
      } catch (error) {
        return failure([{ code: "mapper/project", message: error instanceof Error ? error.message : String(error) }]);
      }
    },
    async close() { await language?.close(); },
  };
}
