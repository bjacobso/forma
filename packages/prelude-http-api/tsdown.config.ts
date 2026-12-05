import { defineConfig } from "tsdown";

export default defineConfig({
  entry: ["src/index.ts"],
  root: "src",
  format: "esm",
  dts: true,
  clean: true,
  platform: "neutral",
  target: "esnext",
  fixedExtension: true,
  unbundle: true,
});
