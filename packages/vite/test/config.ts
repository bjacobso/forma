import { defineConfig } from "vite";
import forma, { type FormaOptions } from "@forma-language/vite";

const options = {
  resources: { suffix: ".catalog.forma.md", preludes: ["documents.lisp"] },
  runtimeSourceMaps: true,
  contracts: [{ file: "review.forma.md", name: "needs-review", from: "./host.js", type: "Rule" }],
} as const satisfies FormaOptions;

export default defineConfig({ plugins: [forma(options)] });

// @ts-expect-error A prelude path must be in an ordered list.
forma({ resources: { suffix: ".catalog.forma.md", preludes: "documents.lisp" } });
