/** Isolated file modules. Hosts own resolution; this entry point is browser-safe. */
export * from "./modules/classify.js";
export * from "./modules/graph.js";
export * from "./modules/check.js";
export * from "./modules/runtime.js";
export * from "./modules/link.js";
export * from "./modules/locations.js";
export * from "./modules/compile-time.js";
export * from "./modules/packages.js";
export { bundledModuleSources } from "./modules/sources.generated.js";
