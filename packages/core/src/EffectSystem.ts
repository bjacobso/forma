/** One Effect system from several prelude-defined libraries.
 * RPC groups, HTTP APIs, and Cluster entities share one elaboration, one
 * mechanics check, and one generated module. The result also describes the
 * system as data: its services, layers, operations, library declarations, and
 * the relations between them.
 */
import type { ModuleGraph } from "./modules/graph.js";
import { registeredEffectExtensions } from "./effect-system/libraries.js";
import { linkEffectSystem, type EffectExtension, type LinkedEffectSystem } from "./effect-system/link.js";

export type { EffectExtension, EffectSystemGraph, SystemEdge, SystemNode } from "./effect-system/link.js";

export interface EffectSystemOptions {
  readonly sourceId?: string;
  /** Libraries whose forms the source may use. Defaults to registered Effect extensions. */
  readonly extensions?: readonly EffectExtension[];
}

export type EffectSystemResult = LinkedEffectSystem;

/** Check and generate one module from a program mixing Effect declarations and
 * library forms, or link a resolved file-module graph with import-selected
 * libraries. Graph results include one entry in `modules` per source module.
 * `system` is present when generation succeeds.
 */
export function generateEffectSystem(source: string | ModuleGraph, options: EffectSystemOptions = {}): EffectSystemResult {
  return linkEffectSystem(source, options.extensions ?? registeredEffectExtensions(), {
    sourceId: options.sourceId ?? "system.lisp", namespace: "effect-system",
  });
}

export {
  analyzeEffects, allowEffects, type EffectAnalysis, type EffectDecision, type EffectSummary, type EffectFinding,
} from "./type/effect-analysis.js";
