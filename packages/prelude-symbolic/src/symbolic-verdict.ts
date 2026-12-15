import type { HonestVerdict, SymbolicObligation, VerificationBound } from "./symbolic-types.js";

/** Only replayed models may enter as witnesses or counterexamples. */
export function classifyVerdict(
  kind: SymbolicObligation["kind"],
  status: "checked" | "unsat" | "unknown" | "unsupported" | "counterexample" | "witness",
  bounds: readonly VerificationBound[] = [],
): HonestVerdict {
  switch (status) {
    case "unknown":
    case "unsupported": return "unknown";
    case "counterexample": return "refuted";
    case "witness": return "proven";
    case "checked":
    case "unsat":
      if (bounds.length) return "bounded";
      return kind === "prove" ? "proven" : "refuted";
  }
}
