# RFC 0031: Semantic REPL and behavioral comparison

| | |
| --- | --- |
| Status | Implemented through Wave 4a (including Host/JSON ABI, MCP, REPL, and SDK transport wiring for all 7 semantic operations) on `feat/semantic-repl-comparison`; Section 10 research backlog remains open |
| Created | 2026-12-12 |
| Related | [RFC 0002](./0002-modules-and-packages.md), [RFC 0010](./0010-live-sessions.md), [RFC 0012](./0012-checked-evaluation.md), [RFC 0015](./0015-tests-in-forma.md), [RFC 0028](./0028-bounded-verification.md), [RFC 0029](./0029-content-addressed-codebase-store.md) |
| Scope | Immutable session-local module graph pinning, pure checked evaluation, lossless structural behavioral comparison, bounded witness discovery, and read-only review proposals across Host ABI, MCP, REPL, and SDK |
| Direction | Pin immutable pure module graphs in bounded session-local registries, evaluate observations through `checkedRun` with zero capabilities and paired step/time limits, and report deterministic, lossless comparison outcomes without mutating live sessions, branches, or files |

## Summary

Today Forma supports live REPL evaluation, file-based checking, MCP file/store tools, and an in-memory content-addressed transaction store ([RFC 0029](./0029-content-addressed-codebase-store.md)). None of these surfaces let an author or coding agent answer a concrete behavioral question such as *"What changes if we raise the meal approval threshold to $100?"* in isolation—comparing two candidate edits on typed inputs, surfacing the exact input where `>` and `>=` disagree, checking existing requirements without rewriting them, and preparing a reviewable proposal.

This RFC specifies a **semantic REPL and behavioral comparison** contract layered over the existing TypeScript host (`TsLanguageHost`):

1. **Frozen G0 contract (`packages/host/src/semantic/contract.ts`).** Browser-safe (zero `node:*` imports) canonical types, resource limits, error codes, pure typed values (`SemanticTypedValue`), validators, deterministic content digests, and the decoupled `SemanticRunner` boundary.
2. **Immutable graph capture (`CapturedGraph`).** Pinning a revision copies the full transitive closure of logical module sources, import edges, ordered preludes, package/project tables, and execution profile into a bounded session-local registry.
3. **Pure checked comparison.** Observations execute via `TsLanguageHost.checkedRun` over generated pure wrapper modules constructed strictly from validated `SemanticTypedValue` nodes, with `grants: []`, `hostCalls: 0`, and explicit paired `steps` + `timeoutMs` budgets.
4. **Structured operations across transports.** Host ABI, JSON ABI, MCP, REPL, and SDK expose all 7 semantic operations: `pin`, `inspect`, `try`, `compare`, `discard`, `distinguish`, and `propose` (`semantic_pin`, `semantic_inspect`, `semantic_try`, `semantic_compare`, `semantic_discard`, `semantic_distinguish`, `semantic_propose`; REPL `:pin`, `:inspect`, `:try`, `:compare`, `:discard`, `:distinguish`, `:propose`). `propose` is strictly **export-only** (`exportOnly: true`, zero disk/branch/store writes).

This RFC adds no new Lisp surface syntax, no new evaluator or solver, and no implicit branch, file, or requirement mutations.

---

## Current host behavior (Wave 0 empirical audit)

Wave 0 probes (`0A` and `0B`, verified against `328bc295`) established five concrete host behaviors and hazards that directly shape this design:

### 1. `checkedRun` vs. `callValue` (`packages/host/src/ts-host.ts`)

- **`TsLanguageHost.callValue` (`ts-host.ts:873-908, 2405-2506`) is unsafe for semantic comparison:**
  - It decodes `ValueProjection` arguments via `kValueFromProjection` and invokes the retained `KFn` directly without typechecking arguments against the export's signature. Passing an invalid `Category` string (`"not-a-category"`) to `required-approvals` silently succeeds and returns `[]`.
  - It attaches no `VMExecutionControlScope` (`timeoutMs` / `shouldAbort`), performs no `maxResultBytes` check, enforces no `checkedRun` capability grants, and hardcodes `sourceId: "value-ref"` (losing author spans).
- **`TsLanguageHost.checkedRun` (`ts-host.ts:1534-1734`) is the safe execution path:**
  - Parses, computes `CapabilityManifest`, enforces `grants: []` and `hostCalls: 0`, runs full Hindley–Milner + union/record/Option typechecking over the module graph, initializes imported library definitions via `ModuleRuntime.initializeDefinitions` (which rejects `service`, `layer`, and `Effect` annotations with `module/effect-runtime` and evaluates only definitions, not stray top-level expressions), executes under `VMExecutionControlScope`, enforces `maxResultBytes` on both `printed` and JSON representations, and locates diagnostics back to author spans.
  - **Library-init `timeoutMs` blind spot (`packages/core/src/modules/runtime.ts:181-190`):** `ModuleRuntime.initializeDefinitions` passes `stepLimit` to `evaluateExprs` without `VMExecutionControlScope`. Therefore, `timeoutMs` MUST always be paired with a finite `steps` cap in `SemanticLimits`.
- **`request.variables` (`ts-host.ts:1639-1641`)** injects runtime bindings into `env` but not into `Engine.typecheck`'s `TypeEnv`, so checked wrappers must serialize structured `SemanticTypedValue` inputs as Forma data literals/constructors rather than passing unchecked `variables` or interpolating raw request text.

### 2. `ValueProjection` vs. lossy `plainJsonFromValue`

- **`ValueProjection` (`ts-host.ts:217-248, 2284-2361`)** is lossless for pure data: it distinguishes `int` vs. `float`, `string` vs. `keyword` vs. `symbol`, `list` vs. `vector`, and projects ADTs (`Option`, `Result`, tagged variants) as `map` with `:_tag`.
- **`plainJsonFromValue` (`packages/host/src/value-projections.ts:64-98`)**, used by `createLanguage().run()` (`packages/host/src/language.ts:479`), is **lossy**: it collapses `int`/`float` to JS `number`, non-finite floats to `null`, `string`/`keyword`/`symbol` to JS `string`, and `list`/`vector` to JS `Array`. Semantic comparison must never coerce through `plainJsonFromValue` or compare rendered strings.

### 3. `TransactionalStore` projection gaps (`packages/core/src/store/index-builder.ts`)

Indexing a multi-module program into `TransactionalStore` and projecting via `exportSnapshotToSources` drops:
1. `(import ...)` forms (`rawDeclarationInfo` at `index-builder.ts:103-183` ignores `import`),
2. `(export ...)` and `(export-from ...)` forms,
3. standalone `(: name Type)` signatures,
4. prelude sources, prelude load order, and `kind: "prelude"` vs. `kind: "source"`,
5. `PackageTable`, `projects`, `typePolicy`, and execution profile.

Reloading projected sources into a fresh `TsSession` fails typechecking with `Unbound variable`. Consequently, a `TransactionalStore` `SnapshotHash` alone cannot reproduce module-graph execution; semantic comparison requires an immutable `CapturedGraph`.

### 4. Session lifecycle & `#sessionTxStores` hazards (`ts-host.ts`, `json-abi.ts`, `repl.ts`, `mcp.ts`)

- **Confirmed `resetSession` bug (`ts-host.ts:1086-1098`):** `resetSession` clears `session.language`, `valueRefs`, `evaluations`, `hostBuiltins`, and `typePolicy`, **but does not clear `#sessionTxStores.get(sessionId)`**. Calling `getSnapshot` after `resetSession` still returns pre-reset committed state.
- **Confirmed `closeSession` leak (`ts-host.ts:1100-1108`):** `closeSession` deletes `#sessions` but does not delete `#sessionTxStores`.
- **Silent `#defaultTxStore` fallback (`ts-host.ts:1456-1473`):** `#txStoreFor(sessionId)` silently returns `#defaultTxStore` when `sessionId` is omitted/falsy. Current MCP store tools (`mcp.ts:448-463`) omit `sessionId` and share `#defaultTxStore` across sessions.
- **`JsonAbi.sessions` mismatch (`json-abi.ts`, `repl.ts:432, 503`):** `createRepl` calls `abi.host.openSession()` directly, so its `sessionId` is absent from `JsonAbi.sessions` and rejected by `handleJson` with `abi/unknown-session`.
- **Live session mutability:** `loadSource` mutates a `TsSession` in place, and MCP file tools re-read from disk on every call. Neither provides an immutable revision handle.

### 5. Unbudgeted fast path (`ts-host.ts:759-777`)

`#evaluateInSessionUnlocated` takes a fast path (`Engine.evaluateInSession`) that **skips `timeoutMs`, `maxExpansionSteps`, and `maxResultBytes`** whenever those fields are omitted. Semantic evaluation MUST use `checkedRun` (or explicitly supply all four budget fields) and never hit the unbudgeted fast path.

---

## Frozen G0 contract & types

The canonical browser-safe contract lives in `packages/host/src/semantic/contract.ts`.

### Core types

```ts
export const SEMANTIC_REPORT_VERSION = 1 as const;
export const SEMANTIC_RUNNER_VERSION = "forma-semantic-runner/1" as const;
export const SEMANTIC_MAX_HOST_CALLS = 0 as const;

export interface SemanticRevisionHandle {
  readonly id: string;            // Server-issued opaque session-local handle
  readonly graphDigest: string;   // "graph:v1:<sha256>"
  readonly profileDigest: string; // "profile:v1:<sha256>"
}

export interface SemanticObservation {
  readonly moduleId: string;
  readonly exportName: string;
}

export interface SemanticCase {
  readonly id: string;
  readonly args: readonly SemanticTypedValue[];
}

export type SemanticOutcome =
  | { readonly kind: "value"; readonly value: SemanticTypedValue }
  | { readonly kind: "domain-error"; readonly error: SemanticTypedValue }
  | {
      readonly kind: "unavailable";
      readonly reason: string;
      readonly code?: SemanticErrorCode | undefined;
      readonly diagnostics: readonly Diagnostic[];
    };

export interface SemanticRow {
  readonly caseId: string;
  readonly left: SemanticOutcome;
  readonly right: SemanticOutcome;
}

export interface SemanticCompareReport {
  readonly version: 1;
  readonly comparisonDigest: string; // "cmp:v1:<sha256>"
  readonly left: SemanticRevisionHandle;
  readonly right: SemanticRevisionHandle;
  readonly observation: SemanticObservation;
  readonly scope: "supplied" | "generated";
  readonly status: "complete" | "inconclusive";
  readonly total: number;
  readonly equal: number;
  readonly changed: number;
  readonly unavailable: number;
  readonly witnesses: readonly SemanticRow[];
  readonly truncated: boolean;
  readonly effectiveLimits: SemanticLimits;
  readonly runnerVersion: string;
  readonly coverageNote: string;
  readonly generationOptions?: SemanticGenerationOptions | undefined;
}
```

### Immutable graph capture (`CapturedGraph`)

`CapturedGraph` captures everything needed to replay a checked pure module graph in a fresh ephemeral `TsSession`:
- `entryModuleId`: normalized logical entry module ID (never leaking raw host paths outside the confined root).
- `modules`: full transitive closure of `CapturedModule` (`moduleId`, exact author `source`, `sourceDigest`, sorted `imports` edges `{ specifier, resolvedModuleId }`).
- `preludes`: `CapturedPrelude[]` (`id`, `source`, `digest`) in **exact load order** (prelude evaluation order is semantically significant).
- `packages`, `projects`, `typePolicy`, `languageProfile`, `engineVersion`, `toolchainDigest`.
- `graphDigest` (`computeGraphDigest`) and `profileDigest` (`computeProfileDigest`).

### Comparison accounting and digest semantics

- **Single accounting per case:** Every accepted input case contributes exactly once to `equal`, `changed`, or `unavailable` (`equal + changed + unavailable === total`). Even if multiple fields inside a returned record differ on a case, that case counts once toward `changed`.
- **Unavailable wins:** If either side produces `unavailable` (timeout, step limit, result-size cap, runtime error), the row is `unavailable`—even if both sides fail identically. Any unrun remainder also counts as `unavailable`.
- **Inconclusive status:** If `unavailable > 0`, `status` is `"inconclusive"`. Known differences in `changed` and `witnesses` are preserved, and incomplete runs are never cached as passing evidence.
- **Complete zero:** `status: "complete"` with `changed === 0` means agreement **only** on the declared/sampled inputs (`coverageNote` states this explicitly; never a global equivalence claim).
- **Preview truncation vs. skipped evaluation:** `truncated: true` means `witnesses` was capped at `effectiveLimits.maxWitnesses` while `changed` still reflects the full evaluated difference count.
- **Deterministic `comparisonDigest`:** Computed via `computeComparisonDigest` over ordered `(left.graphDigest, left.profileDigest)`, `(right.graphDigest, right.profileDigest)`, `observation`, canonicalized `cases`, `scope`, `runnerVersion`, `effectiveLimits`, and `generationOptions`. Excludes session-local opaque `id`s, timestamps, and temporary paths.

---

## Proposed operations

### Waves 1–3 (Core semantic REPL & comparison)

| Operation | Wave | Purpose | Mutates live state? |
| --- | --- | --- | --- |
| `pin` | 2 | Capture a session's or confined file graph's transitive modules, preludes, and profile into an immutable `CapturedGraph`, returning a `SemanticRevisionHandle`. | No (session-local revision registry only) |
| `inspect` | 2 | Query a pinned revision's definition summary (qualified names, type signature, direct dependents, author spans, available evidence refs), distinguishing unknown from empty. | No |
| `try` | 2 | Derive a new immutable candidate `CapturedGraph` from a pinned revision by applying digest-checked in-memory edits atomically. Invalid drafts return diagnostics and cannot execute. | No |
| `compare` | 1–2 | Validate two pinned revisions against an observation and typed case corpus, evaluate both in isolated ephemeral sessions with `grants: []`, and return `SemanticCompareReport`. | No |
| `discard` | 2 | Explicitly release a session-local `SemanticRevisionHandle` from the session's revision registry. | Session-local registry only |

### Wave 4 (Discovery & review)

| Operation | Wave | Purpose | Mutates live state? |
| --- | --- | --- | --- |
| `distinguish` | 4a | Bounded witness search over explicit typed `argDomains`, optional `seedCases`, and safe integer boundary literals (`pred`, `boundary`, `succ` without overflow), shrinking only while replay confirms the difference, returning the smallest *observed* witness and a non-minimality/non-equivalence disclaimer. Exposed as `semanticDistinguish` / `semantic_distinguish` / `:distinguish`. | No |
| `propose` | 4a | Strictly **export-only** (`exportOnly: true`, zero disk/branch/store writes) review bundle builder and validator (`validateProposal` mode) bound to base, candidate, observation, corpus, comparison evidence, runner, policy, and transitive dependency digests, separating `proposedImplementationEdits` from `affectedRequirements` and `proposedRequirementEdits` (`autoApply: false`). Stale proposals, altered dependencies, mismatched evidence, and silent requirement rewrites fail closed. Exposed as `semanticPropose` / `semantic_propose` / `:propose`. | No |

---

## Supported pure subset and explicit exclusions

### Supported in v1

- Pure Forma modules without `service`, `layer`, or `Effect` type annotations (enforced by `ModuleRuntime` with `module/effect-runtime`) and zero host capabilities (`grants: []`, `hostCalls: 0`).
- One pure exported observation function per comparison request (multi-output scenarios use a fixture-owned Forma wrapper returning a record; no domain logic in the engine).
- Lossless `SemanticTypedValue` inputs and outputs:
  - `nil`, `bool`, safe `int` (`Number.isSafeInteger`), finite `float` (`Number.isFinite`), `string`, `keyword`, `symbol`,
  - `list`, `vector` (order-preserving),
  - `record` (unique string keys, order-insensitive, normalized sorted),
  - `map` (unique `SemanticTypedValue` keys, order-insensitive, normalized by canonical key JSON),
  - `none`, `some`, and `variant` (`{ kind: "variant", tag, payload? }`).
- Typed domain errors (`SemanticOutcome.kind === "domain-error"`) when projected faithfully as explicit `Result` / variant data.

### Explicitly excluded in v1

- Functions (`kind: "function"`), opaque host values (`kind: "opaque"`), and resources (`kind: "resource"`)—rejected with `semantic/unsupported-value`.
- Non-finite floats (`NaN`, `Infinity`, `-Infinity`) and unsafe integers—rejected with `semantic/invalid-value`.
- Any effectful execution, host capability calls (`hostCalls > 0`), live journal calls, ambient services, or fallback to the generated Node Effect runner (`runGenerated` in `packages/host/src/cli/mcp-repl.ts`).
- Automatic branch commits, disk writes, or silent requirement/test rewrites.
- Cross-process revision persistence (revisions are strictly session-local and in-memory in this milestone).

---

## Numeric defaults and maxima

Frozen in `packages/host/src/semantic/contract.ts`, informed by the Wave 0A probe (which evaluated a 7501c meal observation in `110` steps) and RFC 0012 host defaults. All caps are validated before allocation and tested at exact boundaries `N` and `N + 1`.

| Limit | Default (`SEMANTIC_DEFAULT_LIMITS`) | Max (`SEMANTIC_MAX_LIMITS`) | Rationale |
| --- | ---: | ---: | --- |
| `maxCases` | `64` | `512` | Covers typical boundary matrices (e.g. 32 expense rows) while bounding per-request work |
| `steps` | `50_000` | `250_000` | Always paired with `timeoutMs`; bounds imported library initialization where `VMExecutionControlScope` is absent |
| `timeoutMs` | `2_000` | `10_000` | Per-case wall-clock deadline in `checkedRun` |
| `maxExpansionSteps` | `10_000` | `50_000` | Bounds macro expansion during parse/check/eval |
| `maxResultBytes` | `65_536` | `1_048_576` | Prevents output bombs across both `printed` and JSON projections |
| `maxWitnesses` | `16` | `128` | Keeps default witness previews concise without lowering `changed` |
| `maxRevisionsPerSession` | `16` | `64` | Bounds in-memory session revision LRU |
| `maxModulesPerGraph` | `32` | `128` | Bounds transitive module capture size |
| `maxModuleBytes` | `256_000` | `1_048_576` | Caps individual module source size before allocation |
| `hostCalls` (fixed) | `0` | `0` | Hard-enforced via `grants: []` (`SEMANTIC_MAX_HOST_CALLS`) |
| `maxValueDepth` (fixed) | `64` | `64` | Guards recursive value validation (`SEMANTIC_MAX_VALUE_DEPTH`) |

---

## Trust and authority assumptions

1. **Zero capabilities:** Every semantic evaluation runs with `grants: []` and `hostCalls: 0`. Undeclared or ungranted effects fail closed before evaluation begins.
2. **Server-resolved session-local handles:** Callers pass `SemanticRevisionHandle`; the host resolves `CapturedGraph` exclusively from the caller's own session registry and never trusts caller-supplied digests as content authority.
3. **No cross-session leakage or silent fallback:** Unknown, stale, evicted, or foreign-session handles fail closed with `semantic/unknown-revision` or `semantic/stale-revision`. Revision registries are cleared on `resetSession`, `closeSession`, REPL `:reset`, and MCP disconnect—never falling back to `#defaultTxStore` or a global map.
4. **Digests convey no authority:** Knowing a `graphDigest` or `profileDigest` does not grant read access to another session's pinned graph.
5. **MCP roots confinement:** In `packages/host/src/cli/mcp.ts`, every entry file, transitively imported relative module, package manifest, and prelude file path must pass `confined()` (both lexical `resolve` and post-symlink `realpathSync`) before reading. Violations fail closed with `semantic/path-escape`. Logical module IDs and diagnostics must not leak host-private absolute paths outside the root.
6. **No secret logging:** Hosts must not log author source, private facts, or raw case inputs.

---

## Error codes

Frozen in `SEMANTIC_ERROR_CODES` (`packages/host/src/semantic/contract.ts`):

| Code | Meaning |
| --- | --- |
| `semantic/invalid-request` | Malformed request envelope, missing handle/observation fields, or invalid `scope`/`generationOptions`. |
| `semantic/invalid-limits` | Non-integer, zero, negative, non-finite, or unknown limit field. |
| `semantic/invalid-value` | Malformed `SemanticTypedValue`, non-finite float, unsafe int, or duplicate record/map key. |
| `semantic/invalid-case` | Malformed case entry or empty case ID. |
| `semantic/duplicate-case-id` | Two or more cases share the same `id`. |
| `semantic/empty-corpus` | `cases` array is empty. |
| `semantic/unknown-revision` | Handle does not exist in the caller's session (unknown, discarded, evicted, or foreign session). |
| `semantic/unknown-export` | Observation `moduleId` or `exportName` is not exported by the revision. |
| `semantic/incompatible-types` | Case arguments or observation return types do not typecheck on one or both revisions. |
| `semantic/unsupported-effect` | Revision declares `service`, `layer`, `Effect`, or requires a host capability. |
| `semantic/unsupported-value` | Input or output contains a `function`, `opaque`, or `resource` value. |
| `semantic/limit-exceeded` | Request or execution exceeded a configured or maximum limit (`maxCases`, `steps`, `timeoutMs`, `maxResultBytes`, nesting depth, etc.). |
| `semantic/stale-revision` | Source digest or base revision no longer matches the expected revision state. |
| `semantic/path-escape` | File or transitive import escaped configured MCP roots. |
| `semantic/internal-error` | Unexpected internal failure inside the semantic runner or host. |

---

## Alternatives considered

- **Direct `TsLanguageHost.callValue`:** Rejected because 0A proved it skips argument typechecking, `timeoutMs`, `maxResultBytes`, capability grants, and author spans.
- **Reusing `TransactionalStore` snapshots as revision handles:** Rejected because 0B proved `exportSnapshotToSources` drops imports, exports, standalone type signatures, and prelude ordering.
- **Comparing via `createLanguage().run()` / `plainJsonFromValue`:** Rejected because `plainJsonFromValue` loses `Int` vs. `Float`, `Keyword` vs. `String` vs. `Symbol`, and `List` vs. `Vector`.
- **Executing comparisons via `runGenerated` (Node `--permission` Effect runner):** Rejected because it spawns subprocesses, breaks browser safety, and targets effectful programs rather than pure checked observations.

---

## Migration and compatibility

- **Browser-safe core:** `packages/host/src/semantic/contract.ts` contains zero `node:*` imports and relies only on pure-JS `canonicalJson` and `sha256` from `@forma-language/core/prelude-sdk`.
- **Optional Host ABI capability:** All seven semantic operations (`semanticPin`, `semanticInspect`, `semanticTry`, `semanticCompare`, `semanticDiscard`, `semanticDistinguish`, `semanticPropose`; JSON ABI `semantic_pin`, `semantic_inspect`, `semantic_try`, `semantic_compare`, `semantic_discard`, `semantic_distinguish`, `semantic_propose`) are exposed as optional methods on `LanguageHost` with capability discovery (`semanticCapabilitiesFor(host)` advertises `"semantic"` when all 7 are present, and `JsonAbi` returns `abi/unsupported` when omitted) so existing third-party adapters continue working without modification.
- **Non-breaking MCP/REPL surfaces:** Existing `diff_snapshots` remains structural; behavioral comparison uses distinct operation names. Existing REPL evaluation and `TsLanguageHost` store APIs remain intact (with `#sessionTxStores` cleanup fixed in Wave 2/G2).
- **Versioned report:** `SemanticCompareReport.version` is frozen at `1`; any breaking schema change requires incrementing the version and updating consumers and fixtures together.

---

## Concrete examples

### Example 1: Expense approval rules (`trials/expense-rules/src/policy.lisp`)

Using the fixture-owned pure wrapper `packages/host/test/semantic-fixtures/expense/observe.lisp` exporting `observe-alice-sample : (-> Int Category PolicyObservation)`:

- **Base:** `(if (> expense.amount 7500) ["manager"] [])` (finance branch `(if (> expense.amount 250000) ...)` unchanged).
- **Candidate A:** `(if (> expense.amount 10000) ["manager"] [])`.
- **Candidate B:** `(if (>= expense.amount 10000) ["manager"] [])`.
- **Corpus (32 cases):** 4 categories (`meals`, `travel`, `software`, `equipment`) × 8 boundary amounts (`7499`, `7500`, `7501`, `9999`, `10000`, `10001`, `250000`, `250001`).

Expected comparison counts (verified by `packages/host/test/semantic-fixtures/oracle.test.ts`):

| Pair | `changed` / `32` | Changed meal cases | Observed direction |
| --- | ---: | --- | --- |
| Base → A | `3` | `meals:7501`, `meals:9999`, `meals:10000` | `required-approvals`: `["manager"]` → `[]`; `bob-can-approve`: `true` → `false` |
| Base → B | `2` | `meals:7501`, `meals:9999` | `required-approvals`: `["manager"]` → `[]`; `bob-can-approve`: `true` → `false` |
| A → B | `1` | `meals:10000` | `required-approvals`: `[]` → `["manager"]`; `bob-can-approve`: `false` → `true` |
| Base → Base | `0` | none | `status: "complete"`, agreement on supplied 32 cases only |

Invariants & requirement impact:
- `alice-can-approve` is `false` in all 32 rows across Base, A, and B.
- Above `250000`, both `"manager"` and `"finance"` are required; at `250000`, `"finance"` is not required.
- Running unmodified `trials/expense-rules/src/policy-test.lisp` passes on Base and fails `"meal over threshold"` and `"other manager allowed"` (at 7501c) on both A and B—reported as affected requirements, never silently rewritten.
- Removing `10000` from the supplied corpus (28 cases) yields `changed: 0` for A → B with an explicit `coverageNote` reflecting the narrower supplied corpus; Wave 4A's bounded witness search (`distinguish`) discovers `meals:10000` from the `10000` boundary literal.

### Example 2: Shipping quote with changed imported helper (`packages/host/test/semantic-fixtures/shipping/`)

A second domain with zero expense-specific logic in the engine:
- `quote.lisp` imports `(import "./rules.lisp" [Tier free-shipping?])` and exports `quote-shipping : (-> Int Tier ShippingQuote)`.
- **Base `rules.lisp`:** `(>= subtotal-cents 5000)` for `"standard"` tier.
- **Candidate `rules.lisp`:** `(>= subtotal-cents 7500)` for `"standard"` tier; `quote.lisp` is byte-for-byte untouched.
- **Corpus (10 cases):** 2 tiers (`standard`, `express`) × 5 subtotals (`4999`, `5000`, `7499`, `7500`, `7501`).
- **Result:** `changed: 2` (`standard:5000` and `standard:7499`, flipping `:free-shipping true -> false`, `:shipping-cents 0 -> 500`, `:total-cents +500`), proving transitive dependency changes are captured in `graphDigest` and observed through an untouched entry module.

---

## Implementation status and observed gate verification

Implemented on branch `feat/semantic-repl-comparison` (base `328bc295` → `b8dd5217`):

### Implemented (Waves 0–4a)

- **G0 — Frozen contract & independent fixtures (`b4b06647`, `7792ada4`):**
  Browser-safe `packages/host/src/semantic/contract.ts` (zero `node:*` imports)
  and hand-reviewed fixtures in `packages/host/test/semantic-fixtures/` (expense
  approval rules and shipping-quote second domain).
- **G1 — Pure checked runner & comparator (`6788f2dd`, `9bac3874`, `ff5d26e9`, `7c8f0e34`):**
  `packages/host/src/semantic/{inputs,runner,equality,compare,index}.ts` and
  `compareCapturedGraphs`, executing observations through `TsLanguageHost.checkedRun`
  with `grants: []`, `hostCalls: 0`, and paired `steps` + `timeoutMs` limits.
  Verified the exact 32-case expense matrix (`Base → A: 3`, `Base → B: 2`,
  `A → B: 1`, `Base → Base: 0`), witness truncation preserving `changed`,
  honest narrower-coverage reporting when `10000` is omitted, deterministic
  `comparisonDigest`, and zero disk or default-store mutation.
- **G2 — Session-local revisions, candidate lifecycle, reflection & Host ABI (`fc9dba01`, `02889a35`, `56f4a6d4`, `d8099d4e`):**
  `packages/host/src/semantic/{revisions,candidates,inspect}.ts`, optional
  `LanguageHost` methods and JSON ABI operations (`semantic_pin`,
  `semantic_inspect`, `semantic_try`, `semantic_compare`, `semantic_discard`),
  wired into `TsLanguageHost` with fixed `resetSession` / `closeSession`
  teardown of `#sessionTxStores` and per-session revision registries.
- **G3 — MCP, REPL, public SDK example & cross-transport parity (`d2228c07`, `438a8cfd`, `3ee04817`, `7ccd2257`):**
  - MCP (`packages/host/src/cli/mcp-semantic.ts`): `semantic_pin`,
    `semantic_inspect`, `semantic_try`, `semantic_compare`, `semantic_discard`
    with `resolve` + `realpathSync` root confinement (`semantic/path-escape`),
    per-connection isolated sessions, and disconnect cleanup, keeping
    `diff_snapshots` structural.
  - REPL (`packages/host/src/semantic/repl-commands.ts`, `repl.ts`, `repl-docs.ts`):
    `:pin`, `:inspect`, `:try`, `:compare`, `:discard` with session-local
    aliases and `--json` canonical payload parity; never invokes the generated
    Effect runner.
  - Public SDK consumer (`examples/semantic-repl/`): imports only from
    `@forma-language/forma` and `@forma-language/forma/host` and demonstrates
    both the 32-case expense experiment and the 10-case shipping-quote domain.
  - Cross-transport parity (`packages/host/test/semantic-g3-parity.test.ts`):
    asserts identical canonical payloads across SDK, MCP (in-memory and
    disk-path), and REPL `--json` on the 32-case expense experiment.
- **G4a — Bounded witness search, export-only review bundle, transport wiring & benchmark task:**
  - `distinguishRevisions` (`packages/host/src/semantic/{generate,distinguish}.ts`):
    extracts safe integer boundary literals, generates deterministic cases over
    explicit `argDomains`, discovers the withheld `meals:10000` witness, and
    shrinks only while replay confirms the difference persists, with explicit
    non-minimality and non-equivalence disclaimers.
  - `buildReviewProposal` / `validateReviewProposal` (`packages/host/src/semantic/review.ts`):
    strictly export-only (`exportOnly: true`, zero disk/branch/store writes)
    review bundle bound to base, candidate, observation, corpus, evidence,
    runner, policy, and transitive dependency digests; fails closed on
    `semantic/stale-proposal`, `semantic/mismatched-evidence`,
    `semantic/altered-dependency`, and `semantic/requirement-rewrite-rejected`.
  - **Transport wiring across Host/JSON ABI, MCP, REPL, and Public SDK:**
    - Host & JSON ABI (`2571ba0f`): `TsLanguageHost.semanticDistinguish` /
      `semanticPropose` and JSON ABI `semantic_distinguish` / `semantic_propose`
      (completing all 7 semantic operations in `SEMANTIC_CAPABILITIES`).
    - MCP: `semantic_distinguish` and `semantic_propose` tools with per-connection
      session isolation, bounded `maxOutputBytes`, and export-only validation.
    - REPL: `:distinguish [--json] <json-spec>` and `:propose [--json] <json-spec>`
      resolving session-local revision aliases with zero writes.
    - Public SDK consumer (`examples/semantic-repl/`): demonstrates the 28-case
      withheld compare (`0 / 28`), `host.semanticDistinguish` discovering
      `meals:10000`, `host.semanticPropose` exporting an `exportOnly: true`
      bundle with separate implementation and requirement edits + owner answer,
      zero disk/branch writes, and `validateProposal` rejecting a stale base.
  - Cold-agent benchmark task registered in `bench/agent/tasks/meal-threshold/`.

### Real observed commands and outputs (verified at `b8dd5217`)

```sh
pnpm turbo build --filter=@forma-language/forma
pnpm --filter @forma-language/host exec vitest run semantic
# Test Files  14 passed (14)
#      Tests  141 passed (141)
# Covers G1 (semantic-integration: 9/9, 3/2/1/0 matrix & isolation),
# G2 (semantic-g2-gate: 4/4, semantic-revisions, semantic-inspect),
# G3 (mcp-semantic: 8/8, repl-semantic: 7/7, semantic-g3-parity: 2/2),
# G4a (semantic-distinguish: 11/11, semantic-review: 6/6).

node --test examples/semantic-repl/verify.mjs
# ✔ expense-demo.mjs imports only from node:*, @forma-language/forma, and @forma-language/forma/host
# ✔ in-repo fixture parity: expense/policy.lisp matches trials/expense-rules/src/policy.lisp
# ✔ Section 1 expense-rules experiment: pin -> inspect -> try -> compare (3/2/1/0) -> discard -> teardown
# ✔ Shipping second-domain experiment: changed imported rules.lisp -> 2 / 10 changed while quote.lisp is untouched
# tests 4, pass 4, fail 0

pnpm bench:validate
# PASS reference meal-threshold (and all registered reference benchmark tasks)
```

### Remaining open / Section 10 research backlog (not implemented)

- **Cross-process revision persistence & atomic store-level proposal apply:**
  Revisions remain strictly session-local and in-memory; `buildReviewProposal`
  emits an export-only bundle without adding a write shortcut to the transaction
  store.
- **Typed semantic reflection inside Forma:** Exposing read-only definition and
  comparison values as typed Forma values via explicit host capabilities.
- **DSL authoring from examples:** Generating an approval vocabulary from
  examples and near misses using existing forms, descriptors, and printing.
- **Vendor risk calendar & clock replay:** Distinguishing calendar semantics
  (e.g., six months vs. 182 days) against explicit clocks.
- **Restricted symbolic reasoning:** Translating a supported predicate subset to
  the symbolic prelude and replaying solver witnesses in the real evaluator.
- **Portable batch execution:** Closed-decision Python batch execution agreeing
  with TypeScript on shared positive, malformed, and overflow vectors.
- **Comparative cross-language benchmark:** Paired cold-agent trials across
  Forma, Clojure with Malli, and TypeScript with Effect.
