# Access Gates Verification Example (`@forma-language/forma/verification`)

Demonstrates a second, completely independent downstream domain (deployment
environment access gates) using the exact same `SymbolicPreludeContributor` hook
and public `@forma-language/forma/verification` exports with
`createFiniteDomainSolverAdapter`.

## Highlights

- Uses `:missing-semantics :three-valued` to show how a naive negation
  `(not (= req.identity.mfa_verified true))` fails open when `mfa_verified` is
  `absent`, producing a revalidated counterexample witness with exact Markdown
  line/column span.
- Demonstrates `proven`, `refuted`, `vacuous` (`symbolic/vacuous-guarantee`),
  `unknown` (unbounded `Int`), and `bounded` (explicit `intBounds` window).

## Run

```sh
node index.mjs
node --test index.test.mjs
```
