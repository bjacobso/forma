import { readFileSync } from "node:fs";
import { join } from "node:path";

async function loadPackage(specifier, workspaceFallback) {
  try {
    return await import(specifier);
  } catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
    return await import(new URL(workspaceFallback, import.meta.url));
  }
}

export const {
  discoverNodeModulesPackages,
  readFormaManifest,
  readNodePackages,
  resolveNodeModulesFormaPackage,
} = await loadPackage("@forma-language/core/node", "../../packages/core/dist/Node.mjs");

export const { bootstrapFromSources, elaborateProgram } = await loadPackage(
  "@forma-language/core/descriptor",
  "../../packages/core/dist/Descriptor.mjs",
);

export const { emitFormTypeScript, renderDeclarativeImports } = await loadPackage(
  "@forma-language/core/descriptor-codegen",
  "../../packages/core/dist/DescriptorCodegen.mjs",
);

export const { preludeSource } = await loadPackage(
  "@forma-language/core/preludes",
  "../../packages/core/dist/Preludes.mjs",
);

/**
 * Discover `@acme/effect-queues` from `node_modules/`, bootstrap its pure-Lisp prelude,
 * check and elaborate the consumer `.lisp` entry, and emit complete Effect 4 TypeScript
 * with declarative imports collected from the package manifest.
 */
export function compileConsumerEntry(entryPath, sourceOverride) {
  const packages = readNodePackages(entryPath);
  if (!packages) {
    throw new Error(`No Forma packages discovered for ${entryPath}`);
  }
  const queuePkgDir = packages.directories.get("@acme/effect-queues");
  if (!queuePkgDir) {
    throw new Error("@acme/effect-queues was not discovered in node_modules/");
  }

  const queueManifest = readFormaManifest(queuePkgDir);
  const preludePath = join(queuePkgDir, queueManifest.prelude ?? queueManifest.exports["."]);
  const prelude = bootstrapFromSources(
    preludeSource("compiler.lisp"),
    readFileSync(preludePath, "utf8"),
  );

  const source = sourceOverride ?? readFileSync(entryPath, "utf8");
  const elaborated = elaborateProgram(source, { prelude });
  const decl = elaborated.declarations[0];
  let rawExpr = "";
  let emittedExpression = "";
  let emittedModule = "";

  if (decl) {
    const descriptor = prelude.descriptions.get(decl.formName);
    rawExpr = emitFormTypeScript(descriptor, decl.payload, prelude.descriptions.list());
    emittedExpression = emitFormTypeScript(descriptor, decl.payload, prelude.descriptions.list(), {
      imports: packages.imports,
    });
    const body = `export const jobs = ${rawExpr};\n`;
    const header = renderDeclarativeImports(body, packages.imports);
    emittedModule = header ? `${header}\n\n${body}` : body;
  }

  return {
    packages,
    elaborated,
    rawExpr,
    emittedExpression,
    emittedModule,
  };
}
