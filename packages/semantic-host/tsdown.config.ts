import { defineConfig } from "tsdown";

export default defineConfig({
  entry: ["src/index.ts", "src/node.ts", "src/cli.ts", "src/verification.ts"],
  format: "esm",
  dts: true,
  clean: true,
  platform: "node",
  target: "esnext",
  fixedExtension: true,
  unbundle: true,
  outDir: "dist",
});
