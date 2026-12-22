import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire, findPackageJSON } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const usage = "Usage: forma build --runExternalCode [-p <tsconfig.json|directory>]";
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));

function projectFile(args: string[]) {
  let project: string | undefined;
  let trusted = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--runExternalCode") trusted = true;
    else if ((arg === "-p" || arg === "--project") && !project && args[i + 1] && !args[i + 1]!.startsWith("-")) {
      project = args[++i];
    } else throw new Error(usage);
  }
  if (!trusted) throw new Error(usage + "\nOnly enable external code for trusted projects.");
  const path = realpathSync(project ?? "tsconfig.json");
  return statSync(path).isDirectory() ? join(path, "tsconfig.json") : path;
}

function compiler(config: string) {
  let manifest: string;
  try {
    manifest = createRequire(config).resolve("typescript/package.json");
  } catch {
    throw new Error("Install TypeScript 7.1 in the project: npm install -D typescript@~7.1.2");
  }
  const { version, bin } = json(manifest);
  const [major, minor] = version.split(".").map(Number);
  if (major !== 7 || minor < 1) throw new Error("Expected TypeScript 7.1 or later in 7.x, found " + version);
  const tsc = join(dirname(manifest), bin.tsc);
  return (args: string[], capture?: string) => {
    const result = spawnSync(process.execPath, [tsc, ...args], {
      cwd: dirname(config), encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, FORMA_BUILD_CAPTURE: capture },
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error((result.stdout + result.stderr).trim() || "TypeScript build failed");
    return result.stdout;
  };
}

function inside(root: string, file: string) {
  const path = relative(root, file);
  return !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
}

// tsc owns project discovery (including imports outside include), checks and
// declarations. Its mapper saves exactly the runtime projection it checked.
function build(config: string, stage: string) {
  const tsc = compiler(config);
  const flags = ["--runExternalCode", "--pretty", "false"];
  const { compilerOptions: options, references, files } = JSON.parse(tsc(["--project", config, ...flags, "--showConfig"]));
  if (!options.outDir || !options.rewriteRelativeImportExtensions) {
    throw new Error("Set compilerOptions.outDir and rewriteRelativeImportExtensions: true in " + config);
  }
  if (references?.length) throw new Error("Build one project without project references.");
  for (const key of ["incremental", "composite", "declarationDir", "noEmit", "emitDeclarationOnly",
    "noCheck", "sourceMap", "inlineSourceMap", "declarationMap"]) {
    if (options[key]) throw new Error("Unsupported build option: " + key);
  }
  const base = dirname(config);
  const pkg = findPackageJSON(pathToFileURL(config));
  if (!pkg || json(pkg).type !== "module" || !["nodenext", "esnext", "preserve"].includes(options.module ?? "nodenext")) {
    throw new Error('Use an ESM project with "type": "module" and module: "NodeNext", "ESNext" or "Preserve".');
  }
  const root = resolve(base, options.rootDir ?? ".");
  const out = resolve(base, options.outDir);
  if (inside(out, root) || !inside(base, out) || out === base) {
    throw new Error("Use a dedicated outDir under the project directory, separate from rootDir.");
  }

  const capture = join(stage, "capture");
  const output = join(stage, "output");
  mkdirSync(capture);
  // Changing outDir also changes TypeScript's implicit exclude. Preserve the
  // original root file list so a rebuild cannot ingest the previous output.
  // A sibling config keeps prelude and contract paths relative to the project.
  const checked = stage + ".json";
  writeFileSync(checked, JSON.stringify({ extends: config, files, include: [] }), { flag: "wx" });
  try {
    tsc(["--project", checked, ...flags, "--noEmitOnError", "--outDir", output], capture);
  } finally {
    rmSync(checked);
  }
  emitRuntime(tsc, stage, root, options.target);
  cpSync(output, out, { recursive: true });
}

function emitRuntime(tsc: ReturnType<typeof compiler>, stage: string, root: string, target?: string) {
  const capture = join(stage, "capture");
  const output = join(stage, "output");
  const entries = readdirSync(capture);
  if (!entries.length) throw new Error("No Forma modules were checked. Register @forma-language/forma in contentMappers and include a .forma.md or .lisp file.");
  const owners = new Map<string, string>();
  const modules = entries.map(entry => {
    const { fileName, code } = json(join(capture, entry));
    if (!inside(root, fileName)) throw new Error(fileName + " is outside rootDir " + root);
    const name = relative(root, fileName).replace(/\.(forma\.md|lisp)$/, ".js");
    const prior = owners.get(name.toLowerCase());
    if (prior || existsSync(join(output, name))) {
      throw new Error("Output collision at " + name + " between " + fileName + " and " + (prior ?? "TypeScript output"));
    }
    owners.set(name.toLowerCase(), fileName);
    // A source like config.d.lisp must not become a declaration file (.d.ts).
    const file = join(capture, entry);
    writeFileSync(file + ".ts", code);
    return { file, destination: join(output, name) };
  });

  // Emit only runtime code. Contracts were already checked against the
  // virtual documents and must never introduce runtime imports or calls.
  const emitConfig = join(stage, "emit.json");
  writeFileSync(emitConfig, JSON.stringify({
    compilerOptions: { target: target ?? "esnext", module: "esnext", noCheck: true, types: [] },
    files: modules.map(({ file }) => file + ".ts"),
  }));
  tsc(["--project", emitConfig]);
  for (const { file, destination } of modules) {
    mkdirSync(dirname(destination), { recursive: true });
    renameSync(file + ".js", destination);
  }
}

export function buildCommand(args: string[]) {
  if (args.includes("--help") || args.includes("-h")) return console.log(usage);
  try {
    const config = projectFile(args);
    // NodeNext checks the package scope of generated declaration paths.
    const stage = mkdtempSync(join(dirname(config), ".forma-build-"));
    try { build(config, stage); }
    finally { rmSync(stage, { recursive: true, force: true }); }
  } catch (error) {
    console.error("forma build: " + (error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  }
}
