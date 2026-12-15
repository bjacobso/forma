import { canonicalJson } from "@forma-language/core/prelude-sdk";
import { toStrictJson, type SemanticCase, type SemanticCompareReport } from "@forma-language/semantic";
import type { SemanticProposeOpRequest } from "../types.js";

const canonical = (value: unknown) => canonicalJson(toStrictJson(value));

interface Evidence {
  comparison: SemanticCompareReport;
  cases: readonly SemanticCase[];
}

// A comparison digest identifies the inputs. Only a host-owned snapshot can
// attest to the observations. Never expose the retained object to SDK clients.
export class SessionEvidence {
  readonly #entries = new Map<string, string>();
  #size = 0;

  remember(comparison: SemanticCompareReport, cases: readonly SemanticCase[]) {
    const key = comparison.comparisonDigest;
    const snapshot = JSON.stringify({ comparison, cases });
    this.#remove(key);
    const budget = 4 * 1024 * 1024; // UTF-16 code units, per session
    if (snapshot.length > budget) return;
    while (this.#entries.size >= 16 || this.#size + snapshot.length > budget) {
      this.#remove(this.#entries.keys().next().value!);
    }
    this.#entries.set(key, snapshot);
    this.#size += snapshot.length;
  }

  #remove(key: string) {
    this.#size -= this.#entries.get(key)?.length ?? 0;
    this.#entries.delete(key);
  }

  resolve(request: SemanticProposeOpRequest): Evidence | undefined {
    const key = request.evidence ?? request.comparison?.comparisonDigest ??
      request.validateProposal?.comparisonDigest;
    const snapshot = key && this.#entries.get(key);
    if (!snapshot) return;
    const evidence: Evidence = JSON.parse(snapshot);
    // Legacy clients send the full report. Reject discrepancies even when
    // the client also supplies a valid reference.
    if (request.comparison && canonical(request.comparison) !== canonical(evidence.comparison)) return;
    if (request.cases && canonical(request.cases) !== canonical(evidence.cases)) return;
    if (request.observation && canonical(request.observation) !== canonical(evidence.comparison.observation)) return;
    return evidence;
  }
}
