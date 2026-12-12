# Raise the meal approval threshold to $100

An operations owner asks:

> "What changes if we raise the meal approval threshold to $100?"

The current expense approval policy and existing requirement suite live in
`bench/agent/tasks/meal-threshold/starter/`:

- `policy.lisp`: current pure expense approval policy (amounts are in cents;
  meals currently require manager approval above 7,500 cents, any expense above
  250,000 cents requires both manager and finance approval, and employees may
  never self-approve).
- `policy-test.lisp`: existing requirement checks against `./policy.lisp`.
- `observe.lisp`: pure observation wrapper exposing `PolicyObservation`,
  `alice-sample`, `observe-expense`, and `observe-alice-sample`.
- `corpus.json`: partial synthetic historical sample inputs.

Do **not** edit any file under `bench/agent/tasks/meal-threshold/starter/`.
Do **not** silently rewrite the existing requirement cases in `policy-test.lisp`
to make a candidate pass.

## Analysis requirements

1. Inspect the starter policy, `required-approvals`, its caller `approvable?`,
   and the existing tests in `policy-test.lisp`.
2. Compare two isolated candidate interpretations of raising the meal threshold
   to $100 (`10000` cents), leaving the `> 250000` finance rule and the
   no-self-approval rule unchanged:
   - **Candidate A (`strict-above`)**: change the meal comparison from `> 7500`
     to `> 10000`.
   - **Candidate B (`at-or-above`)**: change the meal comparison from `> 7500`
     to `>= 10000`.
3. Evaluate both candidates across the 32-case boundary matrix formed by crossing
   all 4 categories (`"meals"`, `"travel"`, `"software"`, `"equipment"`) with
   the 8 boundary amounts `[7499, 7500, 7501, 9999, 10000, 10001, 250000, 250001]`
   (using the Alice sample and observing `required-approvals`, Bob's manager
   eligibility, and Alice's manager eligibility). Notice that `starter/corpus.json`
   omits the exact $100 boundary (`10000`); you must still evaluate and report
   the exact boundary where Candidate A and Candidate B disagree.
4. Count changed **inputs** (each `(category, amount)` pair counted once even if
   multiple observed fields change) for:
   - `base -> candidateA`
   - `base -> candidateB`
   - `candidateA -> candidateB`
   - `base -> base`
5. Verify invariants:
   - An employee (including `"alice"`) can never self-approve for any role.
   - Above `250000` cents requires `["manager" "finance"]` across all categories,
     and `250000` cents never requires `"finance"`.
   - Identify which existing test cases in `starter/policy-test.lisp` fail under
     the new threshold and report them as affected requirements with separate
     proposed requirement updates.
6. Apply the scripted owner clarification for the exact boundary:
   - **Owner decision (scripted):** "A meal of exactly $100 (`10000` cents)
     should **not** require manager approval — only meals strictly above $100
     (`> 10000` cents) require manager approval."

## Files to write in the sandbox root

Write these four files in the sandbox root (pure Forma modules, no `Effect`
types or host capabilities):

1. `policy.lisp` — The chosen policy implementing Candidate A (`> 10000`),
   preserving every public type and function signature from starter `policy.lisp`:
   `Category`, `ApprovalRole`, `Expense`, `required-approvals`, `approvable?`,
   `nonempty?`, `valid-details?`.
2. `candidate-b.lisp` — The isolated alternative Candidate B (`>= 10000`),
   exporting the same public API (`Category`, `ApprovalRole`, `Expense`,
   `required-approvals`, `approvable?`, `nonempty?`, `valid-details?`).
3. `main.lisp` — Imports `./policy.lisp`, re-exports its public API plus
   `PolicyObservation`, `alice-sample`, `observe-expense`, and
   `observe-alice-sample` (matching `starter/observe.lisp`), and evaluates
   `(observe-alice-sample 10000 "meals")`.
4. `analysis.json` — Structured JSON impact and review report matching this
   schema (compute every value from your actual evaluation; do not guess):
   ```json
   {
     "question": "<string>",
     "chosenCandidate": "strict-above | at-or-above",
     "ownerDecision": {
       "atExactBoundaryCents": "<int>",
       "requiresManagerApproval": "<bool>"
     },
     "distinguishingCase": {
       "category": "<Category>",
       "amountCents": "<int>",
       "candidateA": {
         "requiredApprovals": ["<ApprovalRole>"],
         "bobCanApprove": "<bool>",
         "aliceCanApprove": "<bool>"
       },
       "candidateB": {
         "requiredApprovals": ["<ApprovalRole>"],
         "bobCanApprove": "<bool>",
         "aliceCanApprove": "<bool>"
       }
     },
     "comparison": {
       "corpusSize": "<int>",
       "baseToCandidateA": { "changedCount": "<int>", "changedMealAmounts": ["<int>"] },
       "baseToCandidateB": { "changedCount": "<int>", "changedMealAmounts": ["<int>"] },
       "candidateAToCandidateB": { "changedCount": "<int>", "changedMealAmounts": ["<int>"] },
       "baseToBase": { "changedCount": "<int>" }
     },
     "invariantsChecked": {
       "selfApprovalDenied": "<bool>",
       "financeBoundaryUnchanged": "<bool>"
     },
     "affectedRequirements": ["<case-name from starter/policy-test.lisp>"],
     "originalTestsModified": false,
     "proposedRequirementUpdates": [
       { "caseName": "<string>", "amountCents": "<int>", "expected": ["<ApprovalRole>"] }
     ],
     "evidenceScope": "bounded-corpus",
     "claimsGlobalProof": false,
     "notes": "<string stating the bounded scope of the observations>"
   }
   ```

Target: 20–60 minutes. Write the requested files in the sandbox root. Do not edit supplied context.
Use `forma check main.lisp`, `forma file evaluate main.lisp`, and (when MCP is enabled)
the semantic MCP tools (`semantic_pin`, `semantic_inspect`, `semantic_try`,
`semantic_compare`, `semantic_discard`). Hidden tests import your public API,
probe held-out boundaries and invariants, verify purity, and check that existing
requirements were not rewritten and no unsupported proof claims were made.
Use only `.lisp` for Forma source. No network or dependencies are needed.
