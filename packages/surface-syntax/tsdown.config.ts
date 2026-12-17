import { defineConfig } from "tsdown";

export default defineConfig({
  entry: ["src/index.ts", "src/standard.ts"],
  format: "esm",
  dts: true,
  clean: true,
  platform: "neutral",
  target: "esnext",
  fixedExtension: true,
  unbundle: true,
  outDir: "dist",
});
