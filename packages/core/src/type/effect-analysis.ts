import type { CheckedEffectBinding, CheckedEffectProgram } from "./effect-check.js";
import { coversRequirementKey, isSetVariableKey } from "./effect-sets.js";

/** A policy sees a copy of a checked operational Effect signature, never the inference context. */
export interface EffectSummary {
  readonly name: string;
  readonly display: string;
  readonly requirements: readonly string[];
  readonly errors: readonly string[];
}

export interface EffectDecision {
  readonly status: "pass" | "violation" | "unknown";
  readonly reason?: string;
}

export interface EffectAnalysis {
  readonly name: string;
  analyze(summary: EffectSummary): EffectDecision;
}

export interface EffectFinding extends EffectDecision {
  readonly analysis: string;
  readonly binding: string;
  readonly span: CheckedEffectBinding["span"];
}

/** Explicit entry points keep generated bindings and unrelated declarations out of policy decisions. */
export function analyzeEffects(
  program: CheckedEffectProgram,
  bindings: readonly string[],
  analyses: readonly EffectAnalysis[],
): readonly EffectFinding[] {
  if (!program.ok) throw new Error("Effect analyses require a successfully checked program.");
  const findings: EffectFinding[] = [];
  for (const name of bindings) {
    const binding = program.bindings.get(name);
    const summary = binding?.effect && Object.freeze({
      name, display: binding.display,
      requirements: Object.freeze([...binding.effect.requirements.keys()].sort()),
      errors: Object.freeze([...binding.effect.errors.keys()].sort()),
    });
    for (const analysis of analyses) {
      const decision: EffectDecision = summary
        ? analysis.analyze(summary)
        : { status: "unknown", reason: "No operational Effect signature for " + name };
      findings.push({ ...decision, binding: name, span: binding?.span, analysis: analysis.name });
    }
  }
  return findings;
}

/** Check a closed allowlist. An unresolved row variable cannot establish permission. */
export function allowEffects(policy: {
  readonly requirements?: readonly string[];
  readonly errors?: readonly string[];
}): EffectAnalysis {
  const requirements = new Map(policy.requirements?.map(key => [key, undefined] as const));
  const errors = new Set(policy.errors);
  return {
    name: "allow-effects",
    analyze(summary) {
      const keys = [
        ...(policy.requirements ? summary.requirements.filter(k => isSetVariableKey(k) || !coversRequirementKey(requirements, k)) : []),
        ...(policy.errors ? summary.errors.filter(k => isSetVariableKey(k) || !errors.has(k)) : []),
      ];
      const denied = keys.filter(k => !isSetVariableKey(k));
      if (denied.length) return { status: "violation", reason: "Outside the allowlist: " + denied.join(", ") };
      if (keys.length) return { status: "unknown", reason: "Open effect set: " + keys.join(", ") };
      return { status: "pass" };
    },
  };
}
