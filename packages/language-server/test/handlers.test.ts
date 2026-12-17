import { createHash } from "node:crypto";
import { mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, test } from "vitest";
import { TextDocument } from "vscode-languageserver-textdocument";
import { CompletionItemKind, ResponseError, SymbolKind } from "vscode-languageserver";

import {
  FormaWorkspace,
  formatDocument,
  getCompletions,
  getCodeActions,
  getDefinition,
  getDiagnostics,
  getDocumentSymbols,
  getHover,
  getReferences,
  getSemanticTokens,
  getWorkspaceSymbols,
  prepareRename,
  rename,
  semanticTokensLegend,
  toLspDiagnostic,
} from "../src/index.js";

const PRELUDE = `(macro (defstep name) \`(define ~name {:step true}))
(define base 10)
(type WorkflowIR {:trigger String :steps (Optional (List String))})
(form (workflow name {:keys [trigger steps]})
  "A named sequence of steps."
  :types {:name (Declares Workflow) :trigger String :steps (Optional (List String))}
  :ir WorkflowIR {:trigger trigger :steps steps})
`;

const uri = "file:///workspace/source.lisp";

async function setup(source: string) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "forma-ls-")));
  const preludePath = join(directory, "steps.lisp");
  await writeFile(preludePath, PRELUDE);
  const workspace = new FormaWorkspace({ workspaceRoot: directory, preludePaths: ["steps.lisp"] });
  const document = TextDocument.create(uri, "forma", 1, source);
  await workspace.update(document);
  return { workspace, document, preludeUri: pathToFileURL(preludePath).href };
}

const position = (document: TextDocument, text: string, delta = 0, nth = 0) => {
  let offset = -1;
  for (let count = 0; count <= nth; count++) offset = document.getText().indexOf(text, offset + 1);
  if (offset < 0) throw new Error(`no ${text}`);
  return document.positionAt(offset + delta);
};

describe("Forma language server handlers", () => {
  test("unknown form diagnostics retain help, details and an applicable quick fix", async () => {
    const source = '(workflwo onboarding :trigger "hired")';
    const { workspace, document } = await setup(source);
    const diagnostics = getDiagnostics(workspace, document).diagnostics;
    const diagnostic = diagnostics.find((item) => item.code === "elaborate/unknown-form")!;
    expect(diagnostic.message).toContain("\nhelp: ");
    expect(diagnostic.message).toContain("workflow");
    expect(diagnostic.data).toMatchObject({
      details: { name: "workflwo", candidates: expect.arrayContaining(["workflow"]) },
      fix: [{ span: { sourceId: uri, startOffset: 1, endOffset: 9 }, newText: "workflow" }],
    });
    const actions = getCodeActions(workspace, document, {
      textDocument: { uri }, range: diagnostic.range, context: { diagnostics },
    });
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ kind: "quickfix", isPreferred: true, diagnostics: [diagnostic] });
    const corrected = TextDocument.applyEdits(document, actions[0]!.edit!.changes![uri]!);
    expect(corrected).toBe('(workflow onboarding :trigger "hired")');
    await workspace.update(TextDocument.create(uri, "forma", 2, corrected));
    expect(getDiagnostics(workspace, document).diagnostics).toEqual([]);
  });

  test("quick fixes apply all edits together and honor the requested action kind", async () => {
    const { workspace, document } = await setup("(define aa 1)\n(+ aa 2)");
    const diagnostic = toLspDiagnostic(document, {
      code: "test/rename", severity: "info", message: "Rename aa", help: "Use origin.",
      fix: [
        { span: { sourceId: uri, startOffset: 8, endOffset: 10 }, newText: "origin" },
        { span: { sourceId: uri, startOffset: 17, endOffset: 19 }, newText: "origin" },
      ],
    });
    expect(diagnostic.message).toBe("Rename aa\nhelp: Use origin.");
    const params = { textDocument: { uri }, range: diagnostic.range, context: { diagnostics: [diagnostic] } };
    const [action] = getCodeActions(workspace, document, params);
    expect(action!.edit!.changes![uri]).toHaveLength(2);
    expect(TextDocument.applyEdits(document, action!.edit!.changes![uri]!)).toBe("(define origin 1)\n(+ origin 2)");
    expect(getCodeActions(workspace, document, { ...params, context: { ...params.context, only: ["refactor"] } })).toEqual([]);
    const actions = getCodeActions(workspace, document, { ...params, context: { diagnostics: [diagnostic, diagnostic] } });
    expect(actions).toHaveLength(2);
    expect(actions.every((item) => item.isPreferred !== true)).toBe(true);
    expect(getCodeActions(workspace, document, { ...params, context: { diagnostics: [
      { ...diagnostic, data: undefined },
      { ...diagnostic, data: { fix: [] } },
      { ...diagnostic, data: { fix: [{ newText: "oops" }] } },
    ] } })).toEqual([]);
  });

  test("diagnostics report parse and type errors at their ranges", async () => {
    const { workspace, document } = await setup('(define ok (+ base 1))\n(+ 1 "nope")\n(define broken');
    const { diagnostics } = getDiagnostics(workspace, document);
    expect(diagnostics.map((diagnostic) => [diagnostic.code, diagnostic.range.start.line])).toEqual(
      expect.arrayContaining([
        ["parse/syntax", 2],
        ["typecheck/type-mismatch", 1],
      ]),
    );
    expect(diagnostics.every((diagnostic) => diagnostic.source === "forma")).toBe(true);
    expect(diagnostics.some((diagnostic) => diagnostic.range.start.line === 0)).toBe(false);
  });

  test("hover shows types, including names from preludes", async () => {
    const { workspace, document } = await setup("(define double (fn [n] (* n 2)))\n(double base)");
    const hover = getHover(workspace, document, {
      textDocument: { uri },
      position: position(document, "base", 1),
    });
    expect(hover?.contents).toMatchObject({ kind: "markdown" });
    expect(JSON.stringify(hover?.contents)).toContain("base : Int");
    expect(hover?.range).toEqual({
      start: { line: 1, character: 8 },
      end: { line: 1, character: 12 },
    });
  });

  test("completion offers locals, prelude names, forms, and slots", async () => {
    const { workspace, document } = await setup("(define (scale factor) (* factor ))");
    const { items } = getCompletions(workspace, document, {
      textDocument: { uri },
      position: position(document, " ))", 1),
    });
    const byLabel = new Map(items.map((item) => [item.label, item]));
    expect(byLabel.get("factor")?.kind).toBe(CompletionItemKind.Variable);
    expect(byLabel.get("base")).toMatchObject({ kind: CompletionItemKind.Variable, detail: "Int" });
    expect(byLabel.get("workflow")?.kind).toBe(CompletionItemKind.Keyword);

    const slots = await setup('(workflow onboarding :trigger "hired" :');
    const slotItems = getCompletions(slots.workspace, slots.document, {
      textDocument: { uri },
      position: slots.document.positionAt(slots.document.getText().length),
    }).items;
    expect(slotItems.map((item) => [item.label, item.kind])).toEqual([
      [":steps", CompletionItemKind.Property],
    ]);
  });

  test("definitions and references resolve names introduced by prelude macros", async () => {
    const { workspace, document, preludeUri } = await setup("(defstep verify)\n(run verify)\n(log verify)");
    const definition = getDefinition(workspace, document, {
      textDocument: { uri },
      position: position(document, "verify", 0, 1),
    });
    expect(definition).toEqual({
      uri,
      range: { start: { line: 0, character: 9 }, end: { line: 0, character: 15 } },
    });
    const references = getReferences(workspace, document, {
      textDocument: { uri },
      position: position(document, "verify", 0, 1),
      context: { includeDeclaration: false },
    });
    expect(references.map((location) => location.range.start.line)).toEqual([1, 2]);

    const macro = getDefinition(workspace, document, {
      textDocument: { uri },
      position: position(document, "defstep", 1),
    });
    expect(macro).toMatchObject({ uri: preludeUri, range: { start: { line: 0, character: 8 } } });
  });

  test("rename edits every reference, across documents and preludes", async () => {
    const { workspace, document, preludeUri } = await setup("(+ base 1)\n(* base 2)");
    expect(
      prepareRename(workspace, document, { textDocument: { uri }, position: position(document, "base", 1) }),
    ).toEqual({ start: { line: 0, character: 3 }, end: { line: 0, character: 7 } });
    const edit = rename(workspace, document, {
      textDocument: { uri },
      position: position(document, "base", 1),
      newName: "origin",
    });
    if (edit instanceof ResponseError || !edit) throw new Error("rename failed");
    expect(Object.keys(edit.changes ?? {}).sort()).toEqual([uri, preludeUri].sort());
    expect(edit.changes?.[uri]?.map((change) => change.newText)).toEqual(["origin", "origin"]);

    const refused = rename(workspace, document, {
      textDocument: { uri },
      position: position(document, "+", 0),
      newName: "plus",
    });
    expect(refused).toBeInstanceOf(ResponseError);
  });

  test("document symbols list top-level definitions", async () => {
    const { workspace, document } = await setup("(define a 1)\n(define (f x) x)\n(workflow onboarding)");
    expect(getDocumentSymbols(workspace, document).map((symbol) => [symbol.name, symbol.kind])).toEqual([
      ["a", SymbolKind.Variable],
      ["f", SymbolKind.Function],
      ["onboarding", SymbolKind.Struct],
    ]);
  });

  test("workspace symbols search preludes and documents by name, documentation, and IR type", async () => {
    const { workspace } = await setup("(define steps-taken 1)");
    const names = (query: string) => getWorkspaceSymbols(workspace, { query }).map((symbol) => symbol.name);
    expect(names("sequence")).toEqual(["workflow"]);
    expect(names("produces:WorkflowIR")).toEqual(["workflow"]);
    expect(names("steps")[0]).toBe("steps-taken");
    const [workflow] = getWorkspaceSymbols(workspace, { query: "workflow" });
    expect(workflow).toMatchObject({ kind: SymbolKind.Struct, containerName: "WorkflowIR" });
    expect(workflow?.location.uri).toMatch(/steps\.lisp$/);
  });

  test("semantic tokens use the advertised legend", async () => {
    const { workspace, document } = await setup("(define (f x) x)");
    const { data } = getSemanticTokens(workspace, document);
    // define, f, x, x
    expect(data.length).toBe(4 * 5);
    const types = Array.from({ length: data.length / 5 }, (_, index) =>
      semanticTokensLegend.tokenTypes[data[index * 5 + 3]!],
    );
    expect(types).toEqual(["keyword", "function", "parameter", "parameter"]);
  });

  test("formatting returns one full-document edit", async () => {
    const { workspace, document } = await setup("(define   x   1)");
    const edits = formatDocument(workspace, document);
    expect(edits).toHaveLength(1);
    expect(edits[0]?.newText).toBe("(define x 1)\n");
  });

  test("formatting preserves comments, strings and reader forms and declines broken input", async () => {
    const { workspace, document } = await setup('; heading\n(define   x ["a  b" \'foo]) ; trailing\n; ending');
    const formatted = TextDocument.applyEdits(document, formatDocument(workspace, document));
    for (const text of ["; heading", '"a  b"', "'foo", "; trailing", "; ending"]) {
      expect(formatted).toContain(text);
    }
    const broken = TextDocument.create(uri, "forma", 2, "(define x");
    await workspace.update(broken);
    expect(formatDocument(workspace, broken)).toEqual([]);
  });

  test("an open prelude replaces its file for every document", async () => {
    const { workspace, document, preludeUri } = await setup("(+ base 1)");
    const prelude = TextDocument.create(preludeUri, "forma", 2, '(define base "ten")');
    const changed = await workspace.update(prelude);
    expect(changed.map((item) => item.uri)).toContain(uri);
    expect(getDiagnostics(workspace, document).diagnostics.map((d) => d.code)).toContain(
      "typecheck/type-mismatch",
    );
    await workspace.close(preludeUri);
    expect(getDiagnostics(workspace, document).diagnostics).toEqual([]);
  });
});

test("Effect diagnostics, hover and definitions use mechanics checking and update after edits", async () => {
  const source = '(service Clock (: now (Effect Int)))\n(: main (Effect Int [] [Clock.now]))\n(define main (do! [n Clock.now] (succeed (increment n))))\n(: increment (-> Int Int)) (define increment [x] (+ x 1))';
  const {workspace, document} = await setup(source);
  expect(getDiagnostics(workspace, document).diagnostics).toEqual([]);
  const hover = getHover(workspace, document, {textDocument:{uri}, position:position(document, "(increment n)", 1)});
  expect(JSON.stringify(hover?.contents)).toContain("Int");
  const definition = getDefinition(workspace, document, {textDocument:{uri}, position:position(document, "increment", 1)});
  expect(definition).toMatchObject({uri, range:{start:{line:3}}});
  const invalid = TextDocument.create(uri, "forma", 2, source.replace("[Clock.now]", "[]"));
  await workspace.update(invalid);
  const diagnostics = getDiagnostics(workspace, invalid).diagnostics;
  expect(diagnostics.map(d => d.code)).toEqual(["mechanics/undeclared-requirement"]);
  expect(diagnostics[0]?.range.start.line).toBe(2);
});

test("annotated mismatches forward the annotation as related information", async () => {
  const {workspace,document} = await setup('(: value Float)\n(define value "nope")');
  const diagnostic = getDiagnostics(workspace,document).diagnostics.find(d => d.code === "typecheck/type-mismatch")!;
  expect(diagnostic.relatedInformation).toEqual([{message:"Expected type declared here",location:{uri,range:{start:{line:0,character:9},end:{line:0,character:14}}}}]);
});

test("typed holes publish their goal and offer a replacement for each candidate", async () => {
  const { workspace, document } = await setup('(: repair (-> Int Int Int)) (define repair [a b] ?todo)');
  const published = getDiagnostics(workspace, document);
  const diagnostic = published.diagnostics.find(d => d.code === "typecheck/hole")!;
  expect(diagnostic).toBeDefined();
  const actions = getCodeActions(workspace, document, {textDocument:{uri}, range:diagnostic.range, context:{diagnostics:[diagnostic]}});
  expect(actions.map(action => action.edit?.changes?.[uri]?.[0]?.newText)).toEqual(["a", "b", "base", "(repair ?arg1 ?arg2)"]);
  expect(actions.filter(action => action.isPreferred).map(action => action.edit?.changes?.[uri]?.[0]?.newText)).toEqual(["a", "b", "base"]);
  for (const action of actions) expect(action.edit?.changes?.[uri]?.[0]?.range).toEqual(diagnostic.range);
});

test("code actions wire RepairPlans, restrict isPreferred to safe plans without obligations, and reject stale edits", async () => {
  const source = "(define total 10)\n(+ totl 1)";
  const { workspace, document } = await setup(source);
  const digest = createHash("sha256").update(source, "utf8").digest("hex");
  const start = source.indexOf("totl");
  const end = start + "totl".length;

  const diagnostic = toLspDiagnostic(document, {
    code: "typecheck/unbound-symbol",
    severity: "error",
    message: "Unknown symbol totl",
    span: { sourceId: uri, startOffset: start, endOffset: end },
    repairs: [
      {
        id: "safe-no-obligations",
        title: "Replace `totl` with `total`",
        confidence: "safe",
        sourceDigest: digest,
        edits: [{ span: { sourceId: uri, startOffset: start, endOffset: end }, newText: "total" }],
      },
      {
        id: "safe-with-obligations",
        title: "Replace with call `(f ?arg)`",
        confidence: "safe",
        sourceDigest: digest,
        edits: [{ span: { sourceId: uri, startOffset: start, endOffset: end }, newText: "(f ?arg)" }],
        obligations: ["?arg"],
      },
      {
        id: "likely-plan",
        title: "Use `base`",
        confidence: "likely",
        sourceDigest: digest,
        edits: [{ span: { sourceId: uri, startOffset: start, endOffset: end }, newText: "base" }],
      },
      {
        id: "stale-plan",
        title: "Stale replacement",
        confidence: "safe",
        sourceDigest: "0".repeat(64),
        edits: [{ span: { sourceId: uri, startOffset: start, endOffset: end }, newText: "stale" }],
      },
      {
        id: "overlapping-plan",
        title: "Overlapping edits",
        confidence: "safe",
        sourceDigest: digest,
        edits: [
          { span: { sourceId: uri, startOffset: start, endOffset: end }, newText: "a" },
          { span: { sourceId: uri, startOffset: start + 1, endOffset: end }, newText: "b" },
        ],
      },
    ],
  });

  const actions = getCodeActions(workspace, document, {
    textDocument: { uri },
    range: diagnostic.range,
    context: { diagnostics: [diagnostic] },
  });
  expect(actions.map((a) => [a.title, a.isPreferred])).toEqual([
    ["Replace `totl` with `total`", true],
    ["Replace with call `(f ?arg)`", undefined],
    ["Use `base`", undefined],
  ]);
  expect(TextDocument.applyEdits(document, actions[0]!.edit!.changes![uri]!)).toBe("(define total 10)\n(+ total 1)");

  // Even a lone likely/speculative repair plan must NOT be marked isPreferred.
  const onlyLikely = toLspDiagnostic(document, {
    code: "typecheck/type-mismatch",
    severity: "error",
    message: "Type mismatch",
    span: { sourceId: uri, startOffset: start, endOffset: end },
    repairs: [{
      id: "likely-only",
      title: "Try `base`",
      confidence: "likely",
      sourceDigest: digest,
      edits: [{ span: { sourceId: uri, startOffset: start, endOffset: end }, newText: "base" }],
    }],
  });
  const likelyActions = getCodeActions(workspace, document, {
    textDocument: { uri },
    range: onlyLikely.range,
    context: { diagnostics: [onlyLikely] },
  });
  expect(likelyActions).toHaveLength(1);
  expect(likelyActions[0]!.isPreferred).toBeUndefined();

  // Stale document version or changed document text refuses all actions for the stale diagnostic.
  const bumpedDoc = TextDocument.create(uri, "forma", 2, source);
  expect(getCodeActions(workspace, bumpedDoc, {
    textDocument: { uri },
    range: diagnostic.range,
    context: { diagnostics: [diagnostic] },
  })).toEqual([]);

  const editedDoc = TextDocument.create(uri, "forma", 1, source + "\n");
  expect(getCodeActions(workspace, editedDoc, {
    textDocument: { uri },
    range: diagnostic.range,
    context: { diagnostics: [diagnostic] },
  })).toEqual([]);
});

test("typed-hole RepairPlans drive code actions without duplicating details.candidates and refuse stale holes", async () => {
  const source = "(: f (-> Int Int)) (define f [x] ?goal)";
  const { workspace, document } = await setup(source);
  const digest = createHash("sha256").update(source, "utf8").digest("hex");
  const start = source.indexOf("?goal");
  const end = start + "?goal".length;

  const holeDiag = toLspDiagnostic(document, {
    code: "typecheck/hole",
    severity: "error",
    message: "Hole ?goal needs Int",
    span: { sourceId: uri, startOffset: start, endOffset: end },
    details: {
      name: "?goal",
      expected: "Int",
      candidates: ["x", "base"],
      goalId: "goal-1",
      sourceDigest: digest,
    },
    repairs: [
      {
        id: "hole:fill:x",
        title: "Fill `?goal` with `x`",
        confidence: "safe",
        sourceDigest: digest,
        edits: [{ span: { sourceId: uri, startOffset: start, endOffset: end }, newText: "x" }],
      },
      {
        id: "hole:app:inc",
        title: "Fill `?goal` with `(+ ?arg1 ?arg2)`",
        confidence: "speculative",
        sourceDigest: digest,
        edits: [{ span: { sourceId: uri, startOffset: start, endOffset: end }, newText: "(+ ?arg1 ?arg2)" }],
        obligations: ["?arg1", "?arg2"],
      },
    ],
  });

  const actions = getCodeActions(workspace, document, {
    textDocument: { uri },
    range: holeDiag.range,
    context: { diagnostics: [holeDiag] },
  });
  expect(actions.map((a) => [a.title, a.isPreferred])).toEqual([
    ["Fill `?goal` with `x`", true],
    ["Fill `?goal` with `(+ ?arg1 ?arg2)`", undefined],
  ]);

  // Unsupported / stale hole context (mismatched details.sourceDigest) produces no actions.
  const staleHole = toLspDiagnostic(document, {
    code: "typecheck/hole",
    severity: "error",
    message: "Hole ?goal needs Int",
    span: { sourceId: uri, startOffset: start, endOffset: end },
    details: {
      name: "?goal",
      expected: "Int",
      candidates: ["x"],
      sourceDigest: "f".repeat(64),
    },
  });
  expect(getCodeActions(workspace, document, {
    textDocument: { uri },
    range: staleHole.range,
    context: { diagnostics: [staleHole] },
  })).toEqual([]);
});
