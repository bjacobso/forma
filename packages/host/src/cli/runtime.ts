/**
 * Runtime-neutral Effect 4 CLI services for filesystem, path, stdio, and hashing.
 *
 * Keeps CLI commands portable across Node, Cloudflare Workers, browsers, and
 * future native targets while enabling zero-temp-dir in-memory tests via
 * {@link makeMemoryCliLayer}.
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import * as nodePath from "node:path";
import { Cause, Context, Effect, Exit, Layer } from "effect";
import { hashSourceText } from "@forma-language/core/source";

// ---------------------------------------------------------------------------
// Service contracts
// ---------------------------------------------------------------------------

export interface CliFsService {
  readonly readFileString: (path: string) => Effect.Effect<string, Error>;
  readonly readFileBytes: (path: string) => Effect.Effect<Uint8Array, Error>;
  readonly writeFileString: (path: string, content: string) => Effect.Effect<void, Error>;
  readonly writeFileBytes: (path: string, content: Uint8Array) => Effect.Effect<void, Error>;
  readonly exists: (path: string) => Effect.Effect<boolean>;
  readonly isDirectory: (path: string) => Effect.Effect<boolean>;
  readonly isFile: (path: string) => Effect.Effect<boolean>;
  readonly isSymbolicLink: (path: string) => Effect.Effect<boolean>;
  readonly mkdir: (path: string, options?: { readonly recursive?: boolean }) => Effect.Effect<void, Error>;
  readonly readdir: (path: string) => Effect.Effect<readonly string[], Error>;
  readonly realpath: (path: string) => Effect.Effect<string, Error>;
}

export interface CliPathService {
  readonly sep: string;
  readonly isAbsolute: (path: string) => boolean;
  readonly resolve: (...segments: readonly string[]) => string;
  readonly join: (...segments: readonly string[]) => string;
  readonly dirname: (path: string) => string;
  readonly basename: (path: string) => string;
  readonly extname: (path: string) => string;
  readonly relative: (from: string, to: string) => string;
}

export interface CliStdioService {
  readonly writeStdout: (text: string) => Effect.Effect<void>;
  readonly writeStderr: (text: string) => Effect.Effect<void>;
  readonly isStderrTTY: () => boolean;
}

export interface CliRuntimeService {
  readonly kind: "node" | "memory";
  readonly fs: CliFsService;
  readonly path: CliPathService;
  readonly stdio: CliStdioService;
  readonly cwd: () => string;
  readonly env: (name: string) => string | undefined;
  readonly setExitCode: (code: number) => void;
  readonly getExitCode: () => number;
  readonly sha256: (text: string) => string;
}

export class CliFs extends Context.Service<CliFs, CliFsService>()("forma/CliFs") {}

export class CliRuntime extends Context.Service<CliRuntime, CliRuntimeService>()("forma/CliRuntime") {}

export type CliLayer = Layer.Layer<CliRuntime | CliFs>;

export type CliLayerInput =
  | CliLayer
  | Layer.Layer<CliRuntime>
  | { readonly layer: CliLayer };

// ---------------------------------------------------------------------------
// Pure POSIX path helpers (for in-memory / non-Node hosts)
// ---------------------------------------------------------------------------

function normalizePosixSegments(parts: readonly string[], absolute: boolean): string {
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else if (!absolute) {
        stack.push("..");
      }
    } else {
      stack.push(part);
    }
  }
  const joined = stack.join("/");
  if (absolute) return "/" + joined;
  return joined || ".";
}

function posixIsAbsolute(p: string): boolean {
  return p.startsWith("/");
}

function posixResolve(baseCwd: string, ...segments: readonly string[]): string {
  let resolved = "";
  let absolute = false;
  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i]!;
    if (!seg) continue;
    resolved = resolved ? `${seg}/${resolved}` : seg;
    if (seg.startsWith("/")) {
      absolute = true;
      break;
    }
  }
  if (!absolute) {
    resolved = resolved ? `${baseCwd}/${resolved}` : baseCwd;
    absolute = resolved.startsWith("/");
  }
  return normalizePosixSegments(resolved.split("/"), absolute);
}

function posixJoin(...segments: readonly string[]): string {
  const nonEmpty = segments.filter((s) => s.length > 0);
  if (nonEmpty.length === 0) return ".";
  const raw = nonEmpty.join("/");
  return normalizePosixSegments(raw.split("/"), raw.startsWith("/"));
}

function posixDirname(p: string): string {
  if (!p) return ".";
  const trimmed = p.length > 1 && p.endsWith("/") ? p.replace(/\/+$/, "") : p;
  if (!trimmed) return "/";
  const idx = trimmed.lastIndexOf("/");
  if (idx === -1) return ".";
  if (idx === 0) return "/";
  return trimmed.slice(0, idx);
}

function posixBasename(p: string): string {
  const trimmed = p.length > 1 && p.endsWith("/") ? p.replace(/\/+$/, "") : p;
  const idx = trimmed.lastIndexOf("/");
  return idx === -1 ? trimmed : trimmed.slice(idx + 1);
}

function posixExtname(p: string): string {
  const base = posixBasename(p);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot);
}

function posixRelative(baseCwd: string, from: string, to: string): string {
  const absFrom = posixResolve(baseCwd, from);
  const absTo = posixResolve(baseCwd, to);
  if (absFrom === absTo) return "";
  const fromParts = absFrom === "/" ? [] : absFrom.slice(1).split("/");
  const toParts = absTo === "/" ? [] : absTo.slice(1).split("/");
  let common = 0;
  while (common < fromParts.length && common < toParts.length && fromParts[common] === toParts[common]) {
    common++;
  }
  const up = fromParts.slice(common).map(() => "..");
  const down = toParts.slice(common);
  return [...up, ...down].join("/");
}

function makeEnoent(op: string, path: string): NodeJS.ErrnoException {
  const err = new Error(`ENOENT: no such file or directory, ${op} '${path}'`) as NodeJS.ErrnoException;
  err.code = "ENOENT";
  return err;
}

// ---------------------------------------------------------------------------
// Live Node implementation
// ---------------------------------------------------------------------------

function makeNodeFsService(): CliFsService {
  return {
    readFileString: (path) =>
      Effect.try({
        try: () => readFileSync(path, "utf8"),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),
    readFileBytes: (path) =>
      Effect.try({
        try: () => new Uint8Array(readFileSync(path)),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),
    writeFileString: (path, content) =>
      Effect.try({
        try: () => {
          writeFileSync(path, content, "utf8");
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),
    writeFileBytes: (path, content) =>
      Effect.try({
        try: () => {
          writeFileSync(path, content);
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),
    exists: (path) => Effect.sync(() => existsSync(path)),
    isDirectory: (path) =>
      Effect.sync(() => {
        try {
          return statSync(path).isDirectory();
        } catch {
          return false;
        }
      }),
    isFile: (path) =>
      Effect.sync(() => {
        try {
          return statSync(path).isFile();
        } catch {
          return false;
        }
      }),
    isSymbolicLink: (path) =>
      Effect.sync(() => {
        try {
          return lstatSync(path).isSymbolicLink();
        } catch {
          return false;
        }
      }),
    mkdir: (path, options) =>
      Effect.try({
        try: () => {
          mkdirSync(path, { recursive: options?.recursive ?? false });
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),
    readdir: (path) =>
      Effect.try({
        try: () => readdirSync(path),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),
    realpath: (path) =>
      Effect.try({
        try: () => realpathSync(path),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }),
  };
}

function makeNodePathService(): CliPathService {
  return {
    sep: nodePath.sep,
    isAbsolute: nodePath.isAbsolute,
    resolve: (...segments) => nodePath.resolve(...segments),
    join: (...segments) => nodePath.join(...segments),
    dirname: nodePath.dirname,
    basename: nodePath.basename,
    extname: nodePath.extname,
    relative: nodePath.relative,
  };
}

function makeNodeStdioService(): CliStdioService {
  return {
    writeStdout: (text) =>
      Effect.sync(() => {
        process.stdout.write(text);
      }),
    writeStderr: (text) =>
      Effect.sync(() => {
        process.stderr.write(text);
      }),
    isStderrTTY: () => Boolean(process.stderr.isTTY),
  };
}

const nodeFsService: CliFsService = makeNodeFsService();

export const nodeCliRuntime: CliRuntimeService = {
  kind: "node",
  fs: nodeFsService,
  path: makeNodePathService(),
  stdio: makeNodeStdioService(),
  cwd: () => process.cwd(),
  env: (name) => process.env[name],
  setExitCode: (code) => {
    process.exitCode = code;
  },
  getExitCode: () => (typeof process.exitCode === "number" ? process.exitCode : 0),
  sha256: hashSourceText,
};

/** Live Node layer providing {@link CliRuntime} and {@link CliFs}. */
export const NodeCliLayer: CliLayer = Layer.merge(
  Layer.succeed(CliRuntime, nodeCliRuntime),
  Layer.succeed(CliFs, nodeFsService),
);

// ---------------------------------------------------------------------------
// Pure in-memory virtual FS + captured stdio implementation
// ---------------------------------------------------------------------------

export interface MemoryCliOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly isTTY?: boolean;
}

export interface MemoryCliEnvironment {
  readonly layer: CliLayer;
  readonly runtime: CliRuntimeService;
  readonly files: Map<string, string>;
  readonly binaryFiles: Map<string, Uint8Array>;
  readonly directories: Set<string>;
  readonly readFile: (path: string) => string | undefined;
  readonly readFileBytes: (path: string) => Uint8Array | undefined;
  readonly listFiles: () => string[];
  readonly stdout: () => string;
  readonly stderr: () => string;
  readonly exitCode: () => number;
  readonly resetOutput: () => void;
}

/**
 * Create a pure in-memory virtual filesystem and captured stdout/stderr layer
 * for unit tests and non-Node hosts (Workers, browsers, etc.).
 */
export function makeMemoryCliLayer(
  initialFiles: Readonly<Record<string, string>> = {},
  options: MemoryCliOptions = {},
): MemoryCliEnvironment {
  const cwd = posixResolve("/", options.cwd ?? "/workspace");
  const envMap: Readonly<Record<string, string | undefined>> = options.env ?? { NO_COLOR: "1" };
  const isTTY = options.isTTY ?? false;

  const files = new Map<string, string>();
  const binaryFiles = new Map<string, Uint8Array>();
  const directories = new Set<string>(["/"]);
  const textEncoder = new TextEncoder();
  const textDecoder = new TextDecoder();

  const ensureParentDirs = (absPath: string): void => {
    let dir = posixDirname(absPath);
    while (!directories.has(dir)) {
      directories.add(dir);
      const parent = posixDirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  };

  ensureParentDirs(`${cwd}/_`);
  directories.add(cwd);

  for (const [rawPath, content] of Object.entries(initialFiles)) {
    const absPath = posixResolve(cwd, rawPath);
    files.set(absPath, content);
    ensureParentDirs(absPath);
  }

  let stdoutBuffer = "";
  let stderrBuffer = "";
  let currentExitCode = 0;

  const pathService: CliPathService = {
    sep: "/",
    isAbsolute: posixIsAbsolute,
    resolve: (...segments) => posixResolve(cwd, ...segments),
    join: posixJoin,
    dirname: posixDirname,
    basename: posixBasename,
    extname: posixExtname,
    relative: (from, to) => posixRelative(cwd, from, to),
  };

  const fsService: CliFsService = {
    readFileString: (path) =>
      Effect.suspend(() => {
        const abs = posixResolve(cwd, path);
        const content = files.get(abs);
        if (content !== undefined) {
          return Effect.succeed(content);
        }
        const raw = binaryFiles.get(abs);
        if (raw !== undefined) {
          return Effect.succeed(textDecoder.decode(raw));
        }
        return Effect.fail(makeEnoent("open", path));
      }),
    readFileBytes: (path) =>
      Effect.suspend(() => {
        const abs = posixResolve(cwd, path);
        const raw = binaryFiles.get(abs);
        if (raw !== undefined) {
          return Effect.succeed(new Uint8Array(raw));
        }
        const content = files.get(abs);
        if (content !== undefined) {
          return Effect.succeed(textEncoder.encode(content));
        }
        return Effect.fail(makeEnoent("open", path));
      }),
    writeFileString: (path, content) =>
      Effect.sync(() => {
        const abs = posixResolve(cwd, path);
        ensureParentDirs(abs);
        binaryFiles.delete(abs);
        files.set(abs, content);
      }),
    writeFileBytes: (path, content) =>
      Effect.sync(() => {
        const abs = posixResolve(cwd, path);
        ensureParentDirs(abs);
        files.delete(abs);
        binaryFiles.set(abs, new Uint8Array(content));
      }),
    exists: (path) =>
      Effect.sync(() => {
        const abs = posixResolve(cwd, path);
        return files.has(abs) || binaryFiles.has(abs) || directories.has(abs);
      }),
    isDirectory: (path) =>
      Effect.sync(() => {
        const abs = posixResolve(cwd, path);
        return directories.has(abs) && !files.has(abs) && !binaryFiles.has(abs);
      }),
    isFile: (path) =>
      Effect.sync(() => {
        const abs = posixResolve(cwd, path);
        return files.has(abs) || binaryFiles.has(abs);
      }),
    isSymbolicLink: () => Effect.succeed(false),
    mkdir: (path, mkdirOpts) =>
      Effect.suspend(() => {
        const abs = posixResolve(cwd, path);
        if (mkdirOpts?.recursive) {
          ensureParentDirs(abs);
          directories.add(abs);
          return Effect.void;
        }
        const parent = posixDirname(abs);
        if (!directories.has(parent)) {
          return Effect.fail(makeEnoent("mkdir", path));
        }
        directories.add(abs);
        return Effect.void;
      }),
    readdir: (path) =>
      Effect.suspend(() => {
        const abs = posixResolve(cwd, path);
        if (!directories.has(abs)) {
          return Effect.fail(makeEnoent("scandir", path));
        }
        const prefix = abs === "/" ? "/" : `${abs}/`;
        const children = new Set<string>();
        for (const key of [...files.keys(), ...binaryFiles.keys()]) {
          if (key.startsWith(prefix)) {
            const rest = key.slice(prefix.length);
            const slash = rest.indexOf("/");
            children.add(slash === -1 ? rest : rest.slice(0, slash));
          }
        }
        for (const dir of directories) {
          if (dir !== abs && dir.startsWith(prefix)) {
            const rest = dir.slice(prefix.length);
            const slash = rest.indexOf("/");
            if (rest.length > 0) {
              children.add(slash === -1 ? rest : rest.slice(0, slash));
            }
          }
        }
        return Effect.succeed([...children].sort());
      }),
    realpath: (path) =>
      Effect.suspend(() => {
        const abs = posixResolve(cwd, path);
        if (!files.has(abs) && !binaryFiles.has(abs) && !directories.has(abs)) {
          return Effect.fail(makeEnoent("realpath", path));
        }
        return Effect.succeed(abs);
      }),
  };

  const stdioService: CliStdioService = {
    writeStdout: (text) =>
      Effect.sync(() => {
        stdoutBuffer += text;
      }),
    writeStderr: (text) =>
      Effect.sync(() => {
        stderrBuffer += text;
      }),
    isStderrTTY: () => isTTY,
  };

  const runtime: CliRuntimeService = {
    kind: "memory",
    fs: fsService,
    path: pathService,
    stdio: stdioService,
    cwd: () => cwd,
    env: (name) => envMap[name],
    setExitCode: (code) => {
      currentExitCode = code;
    },
    getExitCode: () => currentExitCode,
    sha256: hashSourceText,
  };

  const layer: CliLayer = Layer.merge(
    Layer.succeed(CliRuntime, runtime),
    Layer.succeed(CliFs, fsService),
  );

  return {
    layer,
    runtime,
    files,
    binaryFiles,
    directories,
    readFile: (path: string) => files.get(posixResolve(cwd, path)),
    readFileBytes: (path: string) => {
      const abs = posixResolve(cwd, path);
      const raw = binaryFiles.get(abs);
      if (raw !== undefined) return new Uint8Array(raw);
      const text = files.get(abs);
      return text !== undefined ? textEncoder.encode(text) : undefined;
    },
    listFiles: () => [...new Set([...files.keys(), ...binaryFiles.keys()])].sort(),
    stdout: () => stdoutBuffer,
    stderr: () => stderrBuffer,
    exitCode: () => currentExitCode,
    resetOutput: () => {
      stdoutBuffer = "";
      stderrBuffer = "";
      currentExitCode = 0;
    },
  };
}

// ---------------------------------------------------------------------------
// Effect runners
// ---------------------------------------------------------------------------

function unwrapLayer(input: CliLayerInput): Layer.Layer<CliRuntime> {
  return "layer" in input ? input.layer : input;
}

/**
 * Run a CLI Effect asynchronously against the given layer (defaults to {@link NodeCliLayer}).
 * Preserves the original error object on failure for 100% CLI error compatibility.
 */
export async function runCliEffect<A, E>(
  effect: Effect.Effect<A, E, CliRuntime | CliFs> | Effect.Effect<A, E, CliRuntime>,
  layer: CliLayerInput = NodeCliLayer,
): Promise<A> {
  const provided = Effect.provide(
    effect as Effect.Effect<A, E, CliRuntime>,
    unwrapLayer(layer),
  );
  const exit = await Effect.runPromiseExit(provided);
  if (Exit.isSuccess(exit)) return exit.value;
  throw Cause.squash(exit.cause);
}

/**
 * Run a synchronous CLI Effect against the given layer (defaults to {@link NodeCliLayer}).
 * Preserves the original error object on failure for 100% CLI error compatibility.
 */
export function runCliEffectSync<A, E>(
  effect: Effect.Effect<A, E, CliRuntime | CliFs> | Effect.Effect<A, E, CliRuntime>,
  layer: CliLayerInput = NodeCliLayer,
): A {
  const provided = Effect.provide(
    effect as Effect.Effect<A, E, CliRuntime>,
    unwrapLayer(layer),
  );
  const exit = Effect.runSyncExit(provided);
  if (Exit.isSuccess(exit)) return exit.value;
  throw Cause.squash(exit.cause);
}
