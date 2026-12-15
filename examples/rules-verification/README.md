# Rules Verification Example (`@forma-language/forma/verification`)

Demonstrates a miniature downstream rules prelude (`policy` + `guarantee`) over
nested closed records (`job.custom_attributes.site_type`, `Optional`/`Nullable`
string-literal unions, `:missing-semantics :mismatch`) authored in literate
Markdown and verified purely in Node using `createFiniteDomainSolverAdapter`.

## Files

- `prelude.mjs` — `SymbolicPreludeContributor` defining `(policy ...)` and
  `(guarantee ...)` and compiling guarantees against active policies.
- `account.md` — literate Markdown account with 3 policies and 2 guarantees.
- `index.mjs` — verifies the intact account (both guarantees `proven`) and a
  single-clause mutation (one guarantee `refuted` with a revalidated typed JSON
  witness distinguishing `null` vs `{ $absent: true }` and remapped `.md` span).
- `index.test.mjs` — `node:test` assertions for verdicts, witness assignments,
  Markdown line/column spans, revalidation, and assumptions.

## Run

```sh
node index.mjs
node --test index.test.mjs
```
