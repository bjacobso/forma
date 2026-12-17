import { describe, expect, it } from "vitest";
import {
  TransactionalStore,
  evaluateBranchPolicies,
  exportSnapshotToMarkdown,
  importMarkdownAsTransaction,
  moduleIdToMarkdownPath,
  type BranchPolicy,
  type MarkdownDocumentInput,
  type ProjectionSnapshot,
} from "../../src/StorePolicies.js";
import { buildDefinitionIndexFromSources } from "../../src/store/index-builder.js";
import type { DefHash, DefinitionIndex } from "../../src/store/types.js";

function snapshotFromIndex(
  index: DefinitionIndex,
  hash = "snap:v1:base",
  policies = "policy:v1:default",
): ProjectionSnapshot {
  const bindings = new Map<string, DefHash>();
  for (const record of index.definitions.values()) {
    bindings.set(record.qualifiedName, record.hash);
  }
  return {
    hash,
    parent: null,
    bindings,
    metadata: new Map(index.metadata),
    policies,
    languageProfile: index.languageProfile,
  };
}

describe("Markdown ontology export & transactional store projection", () => {
  it("exports an ontology snapshot (entity, type, error, service, query, workflow-model, define, test) to clean Markdown with frontmatter, section headings, docstrings, and forma fences", () => {
    const ontologyFormsPrelude = `
(type EntityIR {:kind String :name Symbol :fields Syntax})
(type QueryIR {:kind String :name Symbol :from Symbol :select (Optional (List Symbol))})
(type WorkflowModelIR {:kind String :name Symbol :assumptions (Optional (List String))})

(form (entity name fields)
  "Declares an ontology entity."
  :examples [[(entity Person {:name String})]]
  :types {:name Symbol :fields Syntax}
  :ir EntityIR
  {:kind "Entity" :name name :fields fields})

(form (query name {:keys [from select]})
  "Declares a named query."
  :examples [[(query all-people :from Person :select [name])]]
  :types {:name Symbol :from Symbol :select (Optional (List Symbol))}
  :ir QueryIR
  {:kind "Query" :name name :from from :select select})

(form (workflow-model name {:keys [assumptions]})
  "Declares a bounded workflow verification model."
  :examples [[(workflow-model minimal :assumptions ["Finite"])]]
  :types {:name Symbol :assumptions (Optional (List String))}
  :ir WorkflowModelIR
  {:kind "WorkflowModel" :name name :assumptions assumptions})
`;

    const hrOntology = `
(entity Candidate {:name String :email (Optional String) :status String})

(type OfferStatus (Union :draft :sent :accepted))

(error CandidateNotFound {:id String})

(service CandidateRepo
  (: get-candidate (-> String (Effect String [CandidateNotFound]))))

(query active-offers :from Candidate :select [name status])

(workflow-model onboarding
  :assumptions ["Finite hiring states"])

(define (full-label name status)
  "Formats a candidate status label for dashboards."
  (str name " (" status ")"))

(test "full-label formats candidate" (= (full-label "Sam" "hired") "Sam (hired)"))
`;

    const index = buildDefinitionIndexFromSources(
      [{ id: "hr.md", source: `${ontologyFormsPrelude}\n${hrOntology}` }],
      { typecheck: false },
    );

    // Build a snapshot containing only the ontology domain definitions (excluding prelude forms/IR types)
    const preludeNames = new Set(["EntityIR", "QueryIR", "WorkflowModelIR"]);
    const hrBindings = new Map<string, DefHash>();
    for (const record of index.definitions.values()) {
      if (record.moduleId === "hr.md" && record.kind !== "form" && !preludeNames.has(record.name)) {
        hrBindings.set(record.qualifiedName, record.hash);
      }
    }
    const snapshot: ProjectionSnapshot = {
      hash: "snap:v1:hr001",
      parent: null,
      bindings: hrBindings,
      metadata: new Map(index.metadata),
      policies: "policy:v1:hr-policy",
      languageProfile: index.languageProfile,
    };

    const exported = exportSnapshotToMarkdown(snapshot, index, {
      branch: "main",
    });

    expect(exported).toHaveLength(1);
    const doc = exported[0]!;
    expect(doc.id).toBe("hr.md");
    expect(doc.path).toBe("hr.md");
    expect(doc.definitionCount).toBe(8);

    // YAML metadata frontmatter
    expect(doc.markdown).toContain("---\nforma_ontology: true\n");
    expect(doc.markdown).toContain("branch: main\n");
    expect(doc.markdown).toContain("snapshot: snap:v1:hr001\n");
    expect(doc.markdown).toContain("policies: policy:v1:hr-policy\n");
    expect(doc.markdown).toContain("definitions: 8\n---");

    // Clean document title and semantic section headings in canonical order
    const headings = [
      "# hr",
      "## Entities",
      "## Types",
      "## Errors",
      "## Services",
      "## Queries",
      "## Workflow Models",
      "## Definitions",
      "## Tests",
    ];
    let lastPos = -1;
    for (const heading of headings) {
      const pos = doc.markdown.indexOf(heading);
      expect(pos, `Expected heading ${heading}`).toBeGreaterThan(lastPos);
      lastPos = pos;
    }

    // Preserves docstring as prose and emits clean ```forma fences
    expect(doc.markdown).toContain("Formats a candidate status label for dashboards.");
    expect(doc.markdown).toContain("```forma\n(entity Candidate");
    expect(doc.markdown).toContain("```forma\n(query active-offers");
    expect(doc.markdown).toContain("```forma\n(service CandidateRepo");
    expect(doc.markdown).toContain("```forma\n(workflow-model onboarding");
    expect(doc.markdown).toContain('```forma\n(define (full-label name status)');
  });

  it("is prose-invariant: editing Markdown prose, headings, tables, non-Forma fences, and ignore fences produces 0 semantic ops", () => {
    const baseSources = [
      {
        id: "domain/math.lisp",
        source: [
          "(define (add x y)",
          '  "Adds two integers"',
          "  (+ x y))",
          "",
          "(define (double n)",
          "  (add n n))",
        ].join("\n"),
      },
    ];

    const baseIndex = buildDefinitionIndexFromSources(baseSources);
    const baseSnapshot = snapshotFromIndex(baseIndex);

    // Export .lisp snapshot to .md
    const exported = exportSnapshotToMarkdown(baseSnapshot, baseIndex, {
      branch: "main",
    });
    expect(exported).toHaveLength(1);
    expect(exported[0]!.id).toBe("domain/math.lisp");
    expect(exported[0]!.path).toBe("domain/math.md");
    expect(moduleIdToMarkdownPath("domain/math.lisp")).toBe("domain/math.md");

    // Heavily edit Markdown prose, headings, tables, non-Forma blocks, and `forma ignore` blocks
    const proseEditedMarkdown = `${exported[0]!.markdown}
## Architecture Notes (Human Prose)

This section explains **why** \`double\` delegates to \`add\`.

| Function | Complexity |
| --- | --- |
| \`add\` | O(1) |
| \`double\` | O(1) |

\`\`\`json
{"example": "non-forma fence must be ignored"}
\`\`\`

\`\`\`forma ignore
(define (this-is-ignored x) (+ x 999))
\`\`\`

~~~lisp no-check
(define (also-ignored x) (* x 42))
~~~
`;

    // Import using the `.md` output path -> resolves back to `domain/math.lisp` with 0 semantic ops!
    const proposal = importMarkdownAsTransaction(
      baseSnapshot,
      baseIndex,
      [{ id: exported[0]!.path, markdown: proseEditedMarkdown }],
      { branch: "main" },
    );

    expect(proposal.baseSnapshot).toBe(baseSnapshot.hash);
    expect(proposal.operationClass).toBe("impl-edit");
    expect(proposal.operations).toEqual([]);
  });

  it("commits semantic edits inside .md fences through TransactionalStore and surgically updates Markdown while preserving 100% of hand-written prose", () => {
    const policy: BranchPolicy = {
      protected: true,
      requirementEdit: { requireExplicitClass: true, requireApproval: true },
    };
    const store = new TransactionalStore({
      policyEvaluator: evaluateBranchPolicies,
    });

    const originalMd = `---
id: billing
version: 1.0.0
---

# Billing Domain

> Hand-written executive summary that **must survive every store commit verbatim**.

## Pricing Rules

Base subtotal helper:

\`\`\`forma
(define (subtotal price qty)
  (* price qty))
\`\`\`

Reference payload for external integrators (non-Forma fence):

\`\`\`json
{"currency": "USD", "precision": 2}
\`\`\`

Illustrative scratchpad (opt-out fence):

\`\`\`forma ignore
(define (draft-only x) x)
\`\`\`

### Tax Calculation

\`\`\`lisp
(define (with-tax amount)
  (+ amount 10))
\`\`\`
`;

    // Initialize store from extracted code of originalMd
    const initialProposalFromEmpty = importMarkdownAsTransaction(
      {
        hash: "snap:v1:empty",
        parent: null,
        bindings: new Map(),
        metadata: new Map(),
      },
      buildDefinitionIndexFromSources([]),
      [{ id: "billing.md", markdown: originalMd }],
    );
    expect(initialProposalFromEmpty.operations).toHaveLength(2);

    const snap0 = store.createBranchFromSources(
      "main",
      [
        {
          id: "billing.md",
          source: initialProposalFromEmpty.operations
            .map((op) => (op.kind === "add" ? op.source ?? "" : ""))
            .join("\n\n"),
        },
      ],
      { policy, message: "initial billing ontology" },
    );
    const index0 = store.getSnapshotIndex(snap0.hash)!;

    // 1. Unchanged surgical export returns originalMd byte-for-byte verbatim!
    const unchanged = exportSnapshotToMarkdown(snap0, index0, {
      originalMarkdown: new Map([["billing.md", originalMd]]),
    });
    expect(unchanged[0]!.markdown).toBe(originalMd);

    // 2. Semantic edit inside ```lisp fence (change tax from +10 to +15)
    const editedMd = originalMd.replace("(+ amount 10)", "(+ amount 15)");
    const proposal = importMarkdownAsTransaction(
      snap0,
      index0,
      [{ id: "billing.md", markdown: editedMd }],
      { branch: "main", message: "adjust flat tax to 15" },
    );

    expect(proposal.operationClass).toBe("impl-edit");
    expect(proposal.operations).toHaveLength(1);
    expect(proposal.operations[0]).toMatchObject({
      kind: "update",
      qualifiedName: "billing.md::with-tax",
    });

    const commitRes = store.submitTransaction(proposal);
    expect(commitRes.ok).toBe(true);
    if (!commitRes.ok) return;

    // 3. Surgical re-export against originalMd updates ONLY `with-tax` and preserves all prose & non-Forma blocks!
    const snap1 = commitRes.snapshot;
    const index1 = store.getSnapshotIndex(snap1.hash)!;
    const surgical = exportSnapshotToMarkdown(snap1, index1, {
      originalMarkdown: new Map([["billing.md", originalMd]]),
    });

    const out = surgical[0]!.markdown;
    expect(out).toContain("id: billing\nversion: 1.0.0");
    expect(out).toContain(
      "> Hand-written executive summary that **must survive every store commit verbatim**.",
    );
    expect(out).toContain('```json\n{"currency": "USD", "precision": 2}\n```');
    expect(out).toContain("```forma ignore\n(define (draft-only x) x)\n```");
    expect(out).toContain("```forma\n(define (subtotal price qty)\n  (* price qty))\n```");
    expect(out).toContain("```lisp\n(define (with-tax amount)\n  (+ amount 15))\n```");
    expect(out).not.toContain("(+ amount 10)");

    // 4. Add a new definition via transaction -> surgical export appends it without touching existing prose
    const addRes = store.submitTransaction({
      branch: "main",
      baseSnapshot: snap1.hash,
      operationClass: "impl-edit",
      operations: [
        {
          kind: "add",
          qualifiedName: "billing.md::discount",
          source: "(define (discount amount) (- amount 5))",
        },
      ],
    });
    expect(addRes.ok).toBe(true);
    if (!addRes.ok) return;

    const snap2 = addRes.snapshot;
    const index2 = store.getSnapshotIndex(snap2.hash)!;
    const afterAdd = exportSnapshotToMarkdown(snap2, index2, {
      originalMarkdown: new Map([["billing.md", out]]),
    });
    expect(afterAdd[0]!.markdown).toContain(
      "> Hand-written executive summary that **must survive every store commit verbatim**.",
    );
    expect(afterAdd[0]!.markdown).toContain("(define (discount amount) (- amount 5))");
  });

  it("auto-classifies requirement-edit vs impl-edit identically for .md files and enforces branch policy", () => {
    const policy: BranchPolicy = {
      protected: true,
      requirementEdit: { requireExplicitClass: true, requireApproval: true },
    };
    const store = new TransactionalStore({
      policyEvaluator: evaluateBranchPolicies,
    });

    const baseMd = `# Rules Ontology

Core increment function and its verification requirements.

\`\`\`forma
(define (inc x) (+ x 1))

(type PositiveInt (refine Int (fn [n] (> n 0))))

(define inc-monotonic (law (> (inc 1) 1)))

(test "inc adds one" (= (inc 1) 2))
\`\`\`
`;

    const baseLisp = [
      "(define (inc x) (+ x 1))",
      "(type PositiveInt (refine Int (fn [n] (> n 0))))",
      "(define inc-monotonic (law (> (inc 1) 1)))",
      '(test "inc adds one" (= (inc 1) 2))',
    ].join("\n\n");

    const snap0 = store.createBranchFromSources(
      "main",
      [{ id: "rules.md", source: baseLisp }],
      { policy, indexOptions: { typecheck: false } },
    );
    const index0 = store.getSnapshotIndex(snap0.hash)!;

    // 1. Implementation edit inside .md -> "impl-edit"
    const implMd = baseMd.replace("(+ x 1)", "(+ 1 x)");
    const implProposal = importMarkdownAsTransaction(
      snap0,
      index0,
      [{ id: "rules.md", markdown: implMd }],
      { branch: "main", indexOptions: { typecheck: false } },
    );
    expect(implProposal.operationClass).toBe("impl-edit");
    expect(implProposal.operations).toHaveLength(1);

    // 2. Test edit inside .md -> "requirement-edit", rejected without approval, accepted with approval
    const testMd = baseMd.replace("(= (inc 1) 2)", "(= (inc 2) 3)");
    const unapprovedTest = importMarkdownAsTransaction(
      snap0,
      index0,
      [{ id: "rules.md", markdown: testMd }],
      { branch: "main", indexOptions: { typecheck: false } },
    );
    expect(unapprovedTest.operationClass).toBe("requirement-edit");

    const rejected = store.submitTransaction(unapprovedTest);
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.reason).toBe("policy-violation");
      expect(rejected.policyViolations?.[0]?.rule).toBe("requirement-edit");
    }

    const approvedTest = importMarkdownAsTransaction(
      snap0,
      index0,
      [{ id: "rules.md", markdown: testMd }],
      { branch: "main", approvedRequirementEdit: true, indexOptions: { typecheck: false } },
    );
    expect(approvedTest.operationClass).toBe("requirement-edit");
    const accepted = store.submitTransaction(approvedTest);
    expect(accepted.ok).toBe(true);

    // 3. Refined contract edit inside .md -> "requirement-edit"
    const refineMd = baseMd.replace("(> n 0)", "(>= n 0)");
    const refineProposal = importMarkdownAsTransaction(
      snap0,
      index0,
      [{ id: "rules.md", markdown: refineMd }],
      { branch: "main", indexOptions: { typecheck: false } },
    );
    expect(refineProposal.operationClass).toBe("requirement-edit");

    // 4. Law edit inside .md -> "requirement-edit"
    const lawMd = baseMd.replace("(> (inc 1) 1)", "(>= (inc 1) 1)");
    const lawProposal = importMarkdownAsTransaction(
      snap0,
      index0,
      [{ id: "rules.md", markdown: lawMd }],
      { branch: "main", indexOptions: { typecheck: false } },
    );
    expect(lawProposal.operationClass).toBe("requirement-edit");
  });

  it("handles O(1) renames surgically inside existing Markdown fences while preserving prose and shadowed locals", () => {
    const origMd = `# Math Helpers

This note stays intact during O(1) rename.

\`\`\`forma
(define (add x y)
  (+ x y))

(define (double n)
  (add n n))

(define (shadowed add)
  (+ add 1))
\`\`\`
`;

    const baseIndex = buildDefinitionIndexFromSources([
      {
        id: "math.md",
        source: `(define (add x y)
  (+ x y))

(define (double n)
  (add n n))

(define (shadowed add)
  (+ add 1))`,
      },
    ]);
    const baseSnapshot = snapshotFromIndex(baseIndex);
    const addHash = baseSnapshot.bindings.get("math.md::add")!;

    const renamedBindings = new Map(baseSnapshot.bindings);
    renamedBindings.delete("math.md::add");
    renamedBindings.set("math.md::sum", addHash);

    const renamedSnapshot: ProjectionSnapshot = {
      ...baseSnapshot,
      hash: "snap:v1:renamed",
      parent: baseSnapshot.hash,
      bindings: renamedBindings,
    };

    const projected = exportSnapshotToMarkdown(renamedSnapshot, baseIndex, {
      originalMarkdown: [{ id: "math.md", markdown: origMd }] as readonly MarkdownDocumentInput[],
    });

    const out = projected[0]!.markdown;
    expect(out).toContain("This note stays intact during O(1) rename.");
    expect(out).toContain("(define (sum x y)\n  (+ x y))");
    expect(out).toContain("(define (double n)\n  (sum n n))");
    expect(out).toContain("(define (shadowed add)\n  (+ add 1))");

    // Re-importing produces only a single `rename` op
    const proposal = importMarkdownAsTransaction(baseSnapshot, baseIndex, [
      { id: "math.md", markdown: out },
    ]);
    expect(proposal.operations).toEqual([
      {
        kind: "rename",
        from: "math.md::add",
        to: "math.md::sum",
        displayName: "sum",
      },
    ]);
  });

  it("surgically removes definitions (including empty fences) while preserving surrounding prose and CRLF line endings", () => {
    const origMd = [
      "# Inventory",
      "",
      "Keep this top note.",
      "",
      "```forma",
      "(define (keep-fn x) (+ x 1))",
      "",
      "(define (drop-shared x) (+ x 2))",
      "```",
      "",
      "Middle commentary that must remain verbatim.",
      "",
      "```forma",
      "(define (drop-sole x) (* x 3))",
      "```",
      "",
      "Footer note that must remain verbatim.",
      "",
    ].join("\r\n");

    const store = new TransactionalStore({
      policyEvaluator: evaluateBranchPolicies,
    });
    const baseLisp = [
      "(define (keep-fn x) (+ x 1))",
      "(define (drop-shared x) (+ x 2))",
      "(define (drop-sole x) (* x 3))",
    ].join("\n\n");

    const snap0 = store.createBranchFromSources("main", [{ id: "inv.md", source: baseLisp }]);
    const rmRes = store.submitTransaction({
      branch: "main",
      baseSnapshot: snap0.hash,
      operationClass: "impl-edit",
      operations: [
        { kind: "remove", qualifiedName: "inv.md::drop-shared" },
        { kind: "remove", qualifiedName: "inv.md::drop-sole" },
      ],
    });
    expect(rmRes.ok).toBe(true);
    if (!rmRes.ok) return;

    const snap1 = rmRes.snapshot;
    const index1 = store.getSnapshotIndex(snap1.hash)!;
    const projected = exportSnapshotToMarkdown(snap1, index1, {
      originalMarkdown: new Map([["inv.md", origMd]]),
    });

    const out = projected[0]!.markdown;
    expect(out).toContain("Keep this top note.");
    expect(out).toContain("Middle commentary that must remain verbatim.");
    expect(out).toContain("Footer note that must remain verbatim.");
    expect(out).toContain("(define (keep-fn x) (+ x 1))");
    expect(out).not.toContain("drop-shared");
    expect(out).not.toContain("drop-sole");
    // Empty fence around `drop-sole` was removed cleanly (only 1 ```forma fence remains)
    expect(out.match(/```forma/g)).toHaveLength(1);
    // CRLF line endings preserved
    expect(out).toContain("\r\n");
  });
});
