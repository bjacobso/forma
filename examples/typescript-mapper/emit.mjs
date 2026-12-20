import { readFile, readdir, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { createTypeScriptMapper } from "@forma-language/forma/node";
import config from "./tsconfig.json" with { type: "json" };

// This example has one flat input directory and erasable TypeScript.
// tsc already checked contracts, emitted declarations and rewrote imports.
const mapper = await createTypeScriptMapper(config.contentMappers[0].options);
try {
  for (const file of await readdir("src")) {
    if (!file.endsWith(".forma.md") && !file.endsWith(".lisp")) continue;
    const path = "src/" + file;
    const result = await mapper.project(path, await readFile(path, "utf8"));
    if (result.code === undefined) throw new Error(JSON.stringify(result.diagnostics));
    const output = "dist/" + file.replace(/\.(forma\.md|lisp)$/, ".js");
    await writeFile(output, stripTypeScriptTypes(result.code));
  }
} finally {
  await mapper.close();
}
