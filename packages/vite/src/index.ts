import { resolve } from "node:path";
import { createTypeScriptMapper } from "@forma-language/forma/node";
import { normalizePath, transformWithOxc, type Plugin } from "vite";

// Keep the Node-only mapper entry out of emitted declarations. Vite projects
// commonly check their config with moduleResolution: "bundler".
export interface FormaOptions {
  /** Map runtime frames to definitions. Defaults to dev only. Production also needs build.sourcemap. */
  readonly runtimeSourceMaps?: boolean;
  /** Instead of inline options, load one JSON file relative to the Vite root. */
  readonly configFile?: string;
  /** Match catalog files by suffix and load ordered preludes relative to Vite root. */
  readonly resources?: {
    readonly suffix: string;
    readonly preludes: readonly string[];
    /** Include the checked declaration payloads in the client bundle. */
    readonly payloads?: boolean;
    /** Explicit documents to check together. Each import exposes only its own declarations. */
    readonly sources?: readonly string[];
  };
  /** Share mapper settings with TypeScript, which checks host assignability. */
  readonly contracts?: readonly {
    readonly file: string;
    readonly name: string;
    readonly from: string;
    readonly type: string;
  }[];
}

/** Compile standalone Forma programs and resource catalogs with the project's Forma installation. */
export function forma({ runtimeSourceMaps, ...options }: FormaOptions = {}): Plugin {
  let root: string;
  let sourceMap = false;
  let mapper: Awaited<ReturnType<typeof createTypeScriptMapper>> | undefined;
  const watched = new Set<string>();
  const inputs = new Map<string, Set<string>>();

  // A resource projection owns a live language session. Finish requests using
  // the old prelude before closing it, including during a rapid series of edits.
  let pending = Promise.resolve();
  function enqueue<T>(work: () => Promise<T>) {
    const result = pending.then(work);
    pending = result.then(() => {}, () => {});
    return result;
  }
  function reset() {
    return enqueue(async () => {
      const old = mapper;
      mapper = undefined;
      await old?.close();
    });
  }

  return {
    name: "forma",
    enforce: "pre",
    configResolved(config) {
      root = config.root;
      sourceMap = config.command === "serve" ? runtimeSourceMaps !== false : !!runtimeSourceMaps && !!config.build.sourcemap;
      watched.clear();
      inputs.clear();
      if (options.configFile) watched.add(normalizePath(resolve(root, options.configFile)));
      for (const path of options.resources?.preludes ?? []) {
        watched.add(normalizePath(resolve(root, path)));
      }
    },
    async transform(source, id) {
      // Leave ordinary Markdown, virtual modules and Vite asset queries alone.
      if (id.startsWith("\0") || !/\.(?:forma\.md|lisp)$/.test(id) || id.includes("?")) return;
      const dependsOnConfig = options.configFile || options.resources?.sources ||
        (options.resources && id.endsWith(options.resources.suffix));
      const watchInputs = (files: Iterable<string>) => {
        const dependencies = new Set<string>();
        for (const path of files) {
          const file = normalizePath(path);
          if (file === id) continue;
          dependencies.add(file);
          this.addWatchFile(file);
        }
        inputs.set(id, dependencies);
      };
      const result = await enqueue(async () => {
        if (!mapper) {
          try {
            mapper = await createTypeScriptMapper(options, root);
          } catch (error) {
            // Keep known inputs watched even if the new config fails to open.
            if (dependsOnConfig) watchInputs(watched);
            throw error;
          }
          watched.clear();
          for (const file of mapper.watchedFiles) watched.add(normalizePath(file));
        }
        if (dependsOnConfig) watchInputs(mapper.watchedFilesFor?.(id) ?? watched);
        return mapper.project(id, source, { sourceMap });
      });
      if (result.code === undefined) {
        const first = result.diagnostics[0];
        this.error(first?.messageText ?? "Forma projection failed", first?.start ?? 0);
      }
      // Only code is executable. The virtual TypeScript text includes host
      // contract checks, and its offsets do not describe the original file.
      // Older Forma peers and key-only catalogs have no runtime map.
      const { code, map } = await transformWithOxc(result.code, id,
        { lang: "ts", sourcemap: !!result.sourceMap }, result.sourceMap);
      return { code, map: map ?? { mappings: "" } };
    },
    async watchChange(id) {
      if (watched.has(normalizePath(id))) await reset();
    },
    hotUpdate({ file, modules }) {
      const input = normalizePath(file);
      if (!watched.has(input)) return;
      const affected = new Set(modules);
      for (const [id, dependencies] of inputs) {
        if (!dependencies.has(input)) continue;
        const mod = this.environment.moduleGraph.getModuleById(id);
        if (mod) affected.add(mod);
      }
      return [...affected];
    },
    closeBundle: reset,
  };
}

export default forma;
