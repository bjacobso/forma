import { parse, toSExprMany } from "@forma-language/core/reader";
import { sha256 } from "@forma-language/core/artifact";
import {
  verifyWithBackends, type SymbolicModel, type VerificationBackend,
} from "@forma-language/prelude-symbolic";
import type {
  SemanticCase, SemanticObservation, SemanticRevisionHandle, SemanticTypedValue,
} from "@forma-language/semantic";
import type { SemanticHost } from "./ts-host.js";

export interface RevisionVerification {
  readonly sessionId: string;
  /** Authored prove/solve forms, kept separate from candidate edits. */
  readonly laws: string;
  readonly backends: readonly VerificationBackend[];
  readonly timeoutMs?: number;
}

function checkForms(source: string, allowed: readonly string[]) {
  const parsed = parse(source);
  if (parsed.errors.length) throw new Error(parsed.errors[0]!.message);
  const forms = toSExprMany(parsed.redTree);
  if (!forms.length || forms.some(form => form._tag !== "List" ||
      form.items[0]?._tag !== "Sym" || !allowed.includes(form.items[0].name))) {
    throw new Error("Expected only top-level " + allowed.join(", ") + " forms");
  }
  return forms;
}

// The symbolic evaluator runs expressions, not module directives. Blank those
// spans so diagnostics keep the exact offsets and line numbers of definitions.
function symbolicSource(source: string) {
  const forms = checkForms(source, ["define", "type", ":", "export", "import"]);
  const chars = source.split("");
  for (const form of forms) {
    if (form._tag !== "List" || form.items[0]?._tag !== "Sym") continue;
    const [head, specifier, bindings] = form.items;
    if (head.name === "import") {
      if (form.items.length !== 3 || specifier?._tag !== "Str" || specifier.value !== "forma:kernel" ||
          bindings?._tag !== "Vector" || !bindings.items.every(b =>
            b._tag === "Sym" && ["or", "and", "not"].includes(b.name))) {
        throw new Error("Only named kernel imports of or, and and not are supported");
      }
    } else if (head.name !== "export") continue;
    for (let i = form.loc.start; i < form.loc.end; i++) {
      if (chars[i] !== "\n" && chars[i] !== "\r") chars[i] = " ";
    }
  }
  return chars.join("");
}

/** Verify the exact captured implementation. The law digest is independent of its revision. */
export async function verifyRevision(host: SemanticHost, request: RevisionVerification & {
  readonly revision: SemanticRevisionHandle;
}) {
  const { sessionId, revision, laws, backends, timeoutMs } = request;
  if (!backends.length) throw new Error("Supply at least one verification backend");
  const pinned = host.standaloneRevision(sessionId, revision);
  const source = symbolicSource(pinned.source);
  checkForms(laws, ["prove", "solve"]);
  const report = await verifyWithBackends(source + "\n" + laws, backends, {
    sourceId: pinned.sourceId, markdown: false, timeoutMs,
  });
  // A slow backend may finish after reset, discard or eviction.
  host.standaloneRevision(sessionId, pinned.revision);
  return { revision: pinned.revision, moduleId: pinned.sourceId, lawsDigest: sha256(laws), report };
}

export interface VerifiedComparison extends RevisionVerification {
  readonly left: SemanticRevisionHandle;
  readonly right: SemanticRevisionHandle;
  readonly observation: SemanticObservation;
  readonly cases?: readonly SemanticCase[];
  /** Map a law's variables to the observed export's positional parameters. */
  readonly argumentsFor: (law: string, model: SymbolicModel) => readonly SemanticTypedValue[] | undefined;
}

/** Run the same obligations on both sides and replay confirmed counterexamples in Forma. */
export async function compareVerifiedRevisions(host: SemanticHost, request: VerifiedComparison) {
  const { sessionId, argumentsFor } = request;
  const observation = { ...request.observation };
  const cases: SemanticCase[] = structuredClone([...(request.cases ?? [])]);
  const [left, right] = await Promise.all([
    verifyRevision(host, { ...request, revision: request.left }),
    verifyRevision(host, { ...request, revision: request.right }),
  ]);
  if (left.moduleId !== observation.moduleId || right.moduleId !== observation.moduleId) {
    throw new Error("The observation must name the verified module");
  }
  for (const [side, result] of [["left", left], ["right", right]] as const) {
    for (const [index, evidence] of result.report.evidence.entries()) {
      if (evidence.answer.status !== "counterexample" || !evidence.answer.revalidated) continue;
      const args = argumentsFor(evidence.name, structuredClone(evidence.answer.model));
      if (args) cases.push({ id: `replay:${side}:${index}`, args: structuredClone(args) });
    }
  }
  const comparison = cases.length ? await host.semanticCompare({
    sessionId, left: left.revision, right: right.revision, observation, cases,
  }) : undefined;
  // One side may have expired while the other was still proving. Check both
  // even when there were no replay cases and semanticCompare was skipped.
  host.standaloneRevision(sessionId, left.revision);
  host.standaloneRevision(sessionId, right.revision);
  return { left, right, cases, comparison };
}
