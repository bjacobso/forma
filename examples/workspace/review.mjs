import { sources, source, markdown } from "./prelude.mjs";

// Inject the public package entry points so the example runs from an installed
// consumer and the monorepo without a filesystem resolver or source imports.
export async function review({ createLanguage }, {
  createWorkspace, renameAt, authoringReference, compareSnapshots, checkAuthoringExample,
}, { proveBoolean, distinguishBoolean }) {
  const language = await createLanguage({ preludes: [{ id: "documents.lisp", source }] });
  try {
    const ws = await createWorkspace(language, { sources });
    const before = await ws.check();
    const example = await checkAuthoringExample(language, { sources });
    const bad = markdown("(sign approval guid)");
    ws.update({ path: "reviews.md", source: bad });
    const broken = await ws.check();
    const diagnostic = broken.diagnostics[0];
    const [edit] = diagnostic.fix;
    ws.update({ path: edit.span.sourceId, source:
      bad.slice(0, edit.span.startOffset) + edit.newText + bad.slice(edit.span.endOffset) });
    const repaired = await ws.check();
    const guide = repaired.symbols.find(s => s.role === "declaration" && s.name === "guide");
    const edits = renameAt(repaired, guide.path, guide.startOffset, "manual");
    const texts = new Map(repaired.sources.map(f => [f.path, f.source]));
    for (const e of edits.sort((a, b) => b.startOffset - a.startOffset)) {
      const text = texts.get(e.path);
      texts.set(e.path, text.slice(0, e.startOffset) + e.newText + text.slice(e.endOffset));
    }
    for (const [path, source] of texts) ws.update({ path, source });
    const after = await ws.check();
    // The host supplies an explicit review policy. The IR alone does not imply it.
    const model = { variables: ["signed", "reviewed"] };
    const invariant = await proveBoolean({ ...model, when: "(and signed reviewed)" }, "signed");
    const change = await distinguishBoolean(model, "(and signed reviewed)", "reviewed");
    return { example: example.passed, diagnostic, diff: compareSnapshots(before, after),
      invariant, change, reference: authoringReference(language).markdown };
  } finally {
    await language.close();
  }
}
