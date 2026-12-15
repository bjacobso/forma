# Semantic REPL & Behavioral Comparison (Public SDK Example)

This example demonstrates the full RFC 0031 semantic REPL lifecycle (`pin` → `inspect` → `try` → `compare` → `distinguish` → `propose` → `discard` → `closeSession`) using **only** the public `@forma-language/forma` and `@forma-language/forma/semantic` package entrypoints—with zero repo-private `@forma-language/core` or relative source imports.

## What it demonstrates

1. **Expense approval rules (`expense/policy.lisp`, `expense/observe.lisp`)**
   - Pins the immutable base module graph (`observe.lisp` importing `policy.lisp`).
   - Inspects `required-approvals` and `approvable?` (signatures, author spans, and unavailable evidence status).
   - Forks two isolated in-memory candidates from the pinned base without mutating files or live sessions:
     - **Candidate A:** `> 7500` → `> 10000`
     - **Candidate B:** `> 7500` → `>= 10000`
   - Compares all four pairs over the 32-case matrix (4 categories × 8 boundary amounts):
     - `base → candidate-a`: **3 / 32** changed (`meals:7501`, `meals:9999`, `meals:10000`)
     - `base → candidate-b`: **2 / 32** changed (`meals:7501`, `meals:9999`)
     - `candidate-a → candidate-b`: **1 / 32** changed (`meals:10000`, where A and B disagree)
     - `base → base`: **0 / 32** changed (agreement on the supplied 32 cases only)
   - Runs `host.semanticCompare` on a **28-case corpus without `10000`** (`candidate-a → candidate-b` honestly reports **0 / 28** changed), then calls `host.semanticDistinguish` to discover the withheld `meals:10000` witness (`[10000, "meals"]`) separating `> 10000` from `>= 10000`—with an explicit disclaimer that this is the smallest *observed* witness, not a claim of global minimality or global equivalence.
   - Calls `host.semanticPropose` to export an **`exportOnly: true`** review proposal (separating `proposedImplementationEdits` from `affectedRequirements` and `proposedRequirementEdits` with `autoApply: false`, plus the recorded `ownerQuestion`/`ownerAnswer`), verifies **zero disk or branch writes**, revalidates against the current pinned heads, and proves `semanticPropose({ ..., validateProposal })` rejects a stale proposal (`semantic/stale-proposal`) when the base revision changes.
   - Explicitly discards all session-local handles and verifies both post-discard (`semantic/unknown-revision`) and post-close (`semantic/invalid-request`) fail closed.

2. **Shipping quote with changed imported rule (`shipping/rules.lisp`, `shipping/quote.lisp`)**
   - Pins `quote.lisp` importing `rules.lisp`.
   - Modifies **only** the imported helper `rules.lisp` (`>= subtotal-cents 5000` → `>= subtotal-cents 7500`), leaving the observed entry `quote.lisp` untouched.
   - Compares over the 10-case matrix (`standard`, `express` × `4999`, `5000`, `7499`, `7500`, `7501`): **2 / 10** changed (`standard:5000`, `standard:7499`).

## Files

- `package.json`: standalone consumer manifest depending on `@forma-language/forma`.
- `expense/policy.lisp` & `expense/observe.lisp`: expense approval policy (matching `trials/expense-rules/src/policy.lisp`) and pure observation wrapper.
- `shipping/rules.lisp` & `shipping/quote.lisp`: second-domain shipping helper and quote module.
- `expense-demo.mjs`: runnable SDK consumer importing only from `node:*`, `@forma-language/forma`, and `@forma-language/forma/semantic`.
- `verify.mjs`: `node:test` verification suite asserting public-import boundaries, counts, witnesses, withheld-case witness discovery, export-only review proposal validation & stale-base rejection, zero disk/branch writes, and clean teardown.

## Reproduction commands

### 1. From the repository root (against the built package)

```sh
pnpm install --frozen-lockfile
pnpm turbo build --filter=@forma-language/forma
node --test examples/semantic-repl/verify.mjs
```

### 2. In a clean isolated consumer directory (against a packed tarball)

```sh
TMP_DIR="$(mktemp -d)"
pnpm --dir packages/forma pack --out "$TMP_DIR/forma.tgz"
cp -R examples/semantic-repl "$TMP_DIR/consumer"
node -e '
  const fs = require("node:fs");
  const p = process.argv[1];
  const pkg = JSON.parse(fs.readFileSync(p, "utf8"));
  pkg.dependencies["@forma-language/forma"] = "file:" + process.argv[2];
  fs.writeFileSync(p, JSON.stringify(pkg, null, 2) + "\n");
' "$TMP_DIR/consumer/package.json" "$TMP_DIR/forma.tgz"
pnpm --dir "$TMP_DIR/consumer" install --prefer-offline --ignore-scripts --config.auto-install-peers=false
node "$TMP_DIR/consumer/expense-demo.mjs"
node --test "$TMP_DIR/consumer/verify.mjs"
rm -rf "$TMP_DIR"
```
