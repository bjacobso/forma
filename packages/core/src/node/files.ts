/** Filesystem file resolver for `File` holes (RFC 0031). Node-only. */
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { packageOfModule, PACKAGE_ID_PREFIX } from "../modules/packages.js";
import { relativeModuleId } from "../modules/graph.js";
import { fileSource, type FileRefusal, type FileResolver, type FileSource } from "../source/files.js";
import type { NodePackages } from "./package-files.js";

const inside = (directory: string, path: string) => path === directory || path.startsWith(directory + sep);
const toId = (root: string, path: string) => relative(root, path).split(sep).join("/");

/**
 * Resolves `File` paths from absolute importer paths, as the CLI's module
 * graph names files. Files must stay inside `root` and may not be symlinks.
 * Ids are root-relative, so the asset manifest names files the same way on
 * every machine. Importers inside installed packages (`pkg:<name>/<path>`)
 * resolve inside that package's directory and keep their `pkg:` id.
 */
export type NodeFileResolver = FileResolver & {
  /** The absolute path of a file this resolver resolved, by id. */
  readonly pathOf: (id: string) => string | undefined;
};

export function nodeFileResolver(root: string, packages?: NodePackages): NodeFileResolver {
  const realRoot = realpathSync(root);
  const paths = new Map<string, string>();
  const locate = (specifier: string, importerId: string): { readonly id: string; readonly path: string; readonly within: string } | FileRefusal | undefined => {
    if (importerId.startsWith(PACKAGE_ID_PREFIX)) {
      const id = relativeModuleId(specifier, importerId);
      const name = packageOfModule(id);
      const directory = name === undefined ? undefined : packages?.directories.get(name);
      if (name === undefined || directory === undefined) return { error: "outside-project", message: `${specifier} leaves its package.` };
      return { id, path: resolve(directory, id.slice(PACKAGE_ID_PREFIX.length + name.length + 1)), within: realpathSync(directory) };
    }
    const path = resolve(dirname(importerId), specifier);
    return { id: toId(realRoot, path), path, within: realRoot };
  };
  return Object.assign(
    (specifier: string, importerId: string): FileSource | FileRefusal | undefined => {
      const located = locate(specifier, importerId);
      if (!located || "error" in located) return located;
      if (!inside(located.within, located.path)) return { error: "outside-project", message: `${specifier} is outside the project.` };
      let stat;
      try { stat = lstatSync(located.path); }
      catch { return undefined; }
      if (stat.isSymbolicLink()) return { error: "not-a-file", message: "it is a symbolic link" };
      if (!stat.isFile()) return { error: "not-a-file", message: "it is not a regular file" };
      if (!inside(located.within, realpathSync(located.path))) return { error: "outside-project", message: `${specifier} is outside the project.` };
      paths.set(located.id, located.path);
      return fileSource(located.id, readFileSync(located.path));
    },
    {
      pathOf: (id: string) => paths.get(id),
      listSiblings(importerId: string, specifier: string): readonly string[] {
        const located = locate(specifier, importerId);
        if (!located || "error" in located) return [];
        const prefix = specifier.slice(0, specifier.lastIndexOf("/") + 1);
        try {
          return readdirSync(dirname(located.path), { withFileTypes: true })
            .filter(entry => entry.isFile())
            .map(entry => prefix + entry.name)
            .sort();
        } catch { return []; }
      },
    },
  );
}
