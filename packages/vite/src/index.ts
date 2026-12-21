import { resolve } from "node:path";
import { createTypeScriptMapper } from "@forma-language/forma/node";
import { normalizePath, transformWithOxc, type Plugin } from "vite";

// Keep the Node-only mapper entry out of emitted declarations. Vite projects
// commonly check their config with moduleResolution: "bundler".
export interface FormaOptions {
  /** Match catalog files by suffix and load ordered preludes relative to Vite root. */
  readonly resources?: { readonly suffix: string; readonly preludes: readonly string[] };
  /** Share mapper settings with TypeScript, which checks host assignability. */
  readonly contracts?: readonly {
    readonly file: string;
    readonly name: string;
    readonly from: string;
    readonly type: string;
  }[];
}

/** Compile standalone Forma programs and resource catalogs with the project's Forma installation. */
export function forma(options: FormaOptions = {}): Plugin {
  let root: string;
  let mapper: Awaited<ReturnType<typeof createTypeScriptMapper>> | undefined;
  const preludes = new Set<string>();
  const catalogs = new Set<string>();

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
      preludes.clear();
      for (const path of options.resources?.preludes ?? []) {
        preludes.add(normalizePath(resolve(root, path)));
      }
    },
    async transform(source, id) {
      // Leave ordinary Markdown, virtual modules and Vite asset queries alone.
      if (id.startsWith("\0") || !/\.(?:forma\.md|lisp)$/.test(id) || id.includes("?")) return;
      if (options.resources && id.endsWith(options.resources.suffix)) {
        catalogs.add(id);
        for (const file of preludes) this.addWatchFile(file);
      }
      const result = await enqueue(async () => {
        mapper ??= await createTypeScriptMapper(options, root);
        return mapper.project(id, source);
      });
      if (result.code === undefined) {
        const first = result.diagnostics[0];
        this.error(first?.messageText ?? "Forma projection failed", first?.start ?? 0);
      }
      // Only code is executable. The virtual TypeScript text includes host
      // contract checks, and its offsets do not describe the original file.
      const { code } = await transformWithOxc(result.code, id, { lang: "ts", sourcemap: false });
      return { code, map: { mappings: "" } };
    },
    async watchChange(id) {
      if (preludes.has(normalizePath(id))) await reset();
    },
    hotUpdate({ file, modules }) {
      if (!preludes.has(normalizePath(file))) return;
      const affected = new Set(modules);
      for (const id of catalogs) {
        const mod = this.environment.moduleGraph.getModuleById(id);
        if (mod) affected.add(mod);
      }
      return [...affected];
    },
    closeBundle: reset,
  };
}

export default forma;
