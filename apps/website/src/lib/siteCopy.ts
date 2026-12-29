// Page descriptions shared by client-side document metadata and the worker
// that injects metadata into cold playground routes.

export const playgroundDescription =
  "Run Forma's compiler in your browser: domain keywords, inferred effect contracts, and generated targets, one pass at a time.";

export const galleryDescription =
  "Forma examples: domain keywords, effect contracts, and generated targets, then the checked core language underneath.";

export const revisionMeta = {
  title: "Compare three revisions · Forma",
  description: "Edit two copies of a Markdown expense policy and see how Forma detects conflicts, prose edits and changes to shared rules.",
};

export const storeMeta = {
  title: "Effect Meta-IDE Store - Forma",
  description:
    "Interactive in-browser content-addressed transactional store for Forma Effect programs with EvidenceCache, branch policies, CAS rebase, and live Effect TypeScript output.",
};

/** Strips inline-code backticks so markdown-ish copy can be used as metadata. */
export function plainText(text: string): string {
  return text.replaceAll("`", "");
}
