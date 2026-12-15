import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, resolve } from "node:path";
import { defineConfig, type UserConfig } from "tsdown";

type PackageJson = {
  dependencies?: Record<string, string>;
  name?: string;
};

const cwd = process.cwd();
const pkg = JSON.parse(readFileSync(resolve(cwd, "package.json"), "utf8")) as PackageJson;
const packageName = pkg.name ?? basename(cwd);

// Content identity, not the npm version: local edits also invalidate snapshots.
function sourceIdentity(directory: string): string {
  const hash = createHash("sha256");
  const visit = (path: string): void => {
    for (const entry of readdirSync(path,{withFileTypes:true}).sort((a,b) => a.name.localeCompare(b.name))) {
      const file = resolve(path,entry.name);
      if (entry.isDirectory()) visit(file);
      else { hash.update(file.slice(directory.length)); hash.update(readFileSync(file)); }
    }
  };
  visit(directory);
  // Include built workspace dependencies in the identity of cached compiler snapshots.
  for (const name of Object.keys(pkg.dependencies ?? {}).sort()) {
    if (name.startsWith("@forma-language/")) {
      hash.update(name);
      visit(resolve(cwd, "node_modules", name, "dist"));
    }
  }
  hash.update(readFileSync(resolve(cwd,"../../pnpm-lock.yaml")));
  hash.update(readFileSync(resolve(cwd,"../../tsdown.config.ts")));
  return hash.digest("hex");
}

const packageEntries: Record<string, UserConfig["entry"]> = {
  "@forma-language/core": ["src/*.ts"],
  "@forma-language/host": ["src/*.ts", "src/verification/*.ts", "src/cli/mcp.ts"],
};

export default defineConfig({
  name: packageName,
  cwd,
  entry: packageEntries[packageName] ?? ["src/index.ts"],
  root: "src",
  format: "esm",
  dts: true,
  clean: true,
  platform: "node",
  target: "esnext",
  define: packageName === "@forma-language/core" ? {__FORMA_BUILD_ID__:JSON.stringify(sourceIdentity(resolve(cwd,"src")))} : {},
  fixedExtension: packageName === "@forma-language/core" || packageName === "@forma-language/host",
  unbundle: true,
});
