# Evidence Audit Report — `examples/verified-ledger` (Card 5B)

- **Base commit:** `68f75964e0c80627f882f3dc27094569d67099ff` (Gate G4)
- **Audit runner:** `examples/verified-ledger/audit/index.mjs` (`runEvidenceAudit()`)
- **Audit test suite:** `examples/verified-ledger/audit/audit.test.mjs` (`7/7` passing)
- **Overall verdict:** `ok: true`, `headlineFalsified: false`

## 1. Tool Versions Verified

| Tool | Installed (`--version`) | Recorded (`recorded-run.json`) | Match |
| --- | --- | --- | --- |
| Node.js | `v24.14.1` | `24.14.1` | Yes |
| Z3 | `Z3 version 5.5.0 - 64 bit` | `Z3 version 5.5.0 - 64 bit` | Yes |
| Lean 4 | `Lean (version 4.36.0, arm64-apple-darwin24.6.0, commit 611c117bfaf7b7ae1cfcf246ce6fba31e8f509e9, Release)` | `Lean (version 4.36.0, arm64-apple-darwin24.6.0, commit 611c117bfaf7b7ae1cfcf246ce6fba31e8f509e9, Release)` | Yes |

## 2. On-Disk Digests & Report Integrity

All on-disk files were hashed directly with SHA-256 and cross-checked against `FROZEN_G1_HASHES`, `FROZEN_G2_HASHES`, and `examples/verified-ledger/fixtures/report/recorded-run.json`:

| Artifact | SHA-256 Digest | Matches Frozen & Recorded |
| --- | --- | --- |
| `examples/verified-ledger/transition.lisp` | `sha256:19d3ee065e96cc0b2467eefa26e91ed5eb2013bc7d50607d69f8db19491a3a80` | Yes |
| `examples/verified-ledger/laws.lisp` | `sha256:dc4d59a07ec6f7841cbc0dbb5fb2d1a53a2a2abad9ad9a175874b51c054029af` | Yes |
| `examples/verified-ledger/operation.lisp` | `sha256:b65e98b14763d2d44c867e8adb2ed386ef88858f7319f436fe027be22d7d4a60` | Yes |
| `examples/verified-ledger/oracle/index.mjs` | `sha256:8ccdbbb834232cd5bf23d9d73d356748032f4aa10ad4458861f934e09788a426` | Yes |
| `recorded-run.json` (`evidenceHash`) | `sha256:b96103b34bbd7b7e54874721d814568d191e772bba5cb1ce0c006b8848186a4b` | Yes |

`validateReport(recorded, { requireLiveEvidence: true, expectedSources })` returned `ok: true` with `0` errors. A negative-control test mutating `m1Summary.changedCount` from `50` to `49` was rejected (`evidenceHashMatches: false`, `ok: false`).

## 3. Independent Solver Reconstructions

Both checks were constructed and executed directly against the installed binaries without importing `examples/verified-ledger/proof/index.mjs` or `@forma-language/prelude-symbolic`.

### 3.1 Independent Z3 (`QF_LIA`) for `L2-conservation`

- **Base (`credit_delta = n` on success):**
  - Script digest: `sha256:e9ae6e2517f528aa690eda86e9f4dbf9e7919aec1bb1b91b31c46758cc373a8a`
  - Result: `unsat` (exit `0`) — no admitted input violates conservation.
- **Mutant M1 (`credit_delta = n - 1` on success):**
  - Script digest: `sha256:f4e71d03d45d90c45e3c97f3888a1845e2c1a3c9f7fd53455356926f1d83df31`
  - Result: `sat` (exit `0`)
  - Concrete counterexample model: `(a = 1, b = 0, n = 1, s = false)` -> `debitDelta = -1`, `creditDelta = 0`, `nextDebit = 0`, `nextCredit = 0`.
  - Check: `nextDebit + nextCredit = 0 != 1 = a + b` and `debitDelta + creditDelta = -1 != 0`.

### 3.2 Independent Lean 4 (`lean --stdin`) for `L2-conservation`

- **Base theorem (`L2_conservation_independent`):**
  - Script digest: `sha256:9c03016f3aeb8eb1c60356237b9b2bdb112e0a10d914bfb18ab2ae55de731254`
  - Result: exit `0`
  - `#print axioms L2_conservation_independent`: `[propext, Classical.choice, Quot.sound]` (standard Lean axioms only; no `sorryAx`).

## 4. Independent 350-Case Grid & Mutant Counts

Recomputed from scratch over `a = 0..4`, `b = 0..4`, `n = -1..5`, `s = false, true` without importing `oracle/index.mjs`:

| Metric | Independent Count | Contract / Recorded | Match |
| --- | ---: | ---: | --- |
| Total cases | 350 | 350 | Yes |
| `Success` | 50 | 50 | Yes |
| `SameAccount` | 175 | 175 | Yes |
| `InvalidAmount` | 50 | 50 | Yes |
| `InsufficientFunds` | 75 | 75 | Yes |
| M1 changed (`n - 1` credit) | 50 (first `(1,0,1,false)`) | 50 (`(1,0,1,false)`) | Yes |
| M2 changed (`n >= a` funds guard) | 20 (first `(1,0,1,false)`) | 20 (`(1,0,1,false)`) | Yes |
| M3 changed (`±(n - 1)` postings) | 50, `0` conservation violations (first `(1,0,1,false)`) | 50, `0` conservation violations | Yes |

## 5. Arithmetic Boundaries & Falsification Attempts

Admitted single-step input bounds: `a, b ∈ [0, 1_000_000]`, `n ∈ [-1_000_000, 1_000_000]`. Maximum single-step credit balance is `2_000_000`, which is well below `Number.MAX_SAFE_INTEGER` (`9_007_199_254_740_991`).

| Attempt | Probe | Observation | Falsifies Headline? |
| --- | --- | --- | --- |
| 1. Repeated-transfer non-closure | Pass `(a=1_000_000, b=2_000_000, n=1, s=false)` into a second step | Rejected by `validateDomainInput`; contract explicitly sets `singleStepOnly: true`. | No |
| 2. JS safe-integer vs unbounded `Int` | Pass `MAX_SAFE_INTEGER + 1`, fractional `1.5`, and string `"false"` | All rejected at the host boundary before entering the transition model. | No |
| 3. Conservation bypass (`M3`) | Apply `±(n - 1)` postings so `L2-conservation` still holds (`0` violations) | `L3-exact-amounts` refutes M3 at `(1,0,1,false)` and the grid detects `50` diffs. | No |
| 4. Report & repair consistency | Check `fixture !== true`, repair winner `n`, `0` diffs, unseen case, and repaired SHA-256 | Live report; repaired SHA-256 matches frozen `transition.lisp`. | No |

## 6. Claims Established

- Source digests (`transition.lisp`, `laws.lisp`, `operation.lisp`, `oracle/index.mjs`) and `recorded-run.json` (`evidenceHash` and RFC 0032 live-evidence validation) are intact and untampered.
- Independent Z3 5.5.0 and Lean 4.36.0 checks corroborate `L2-conservation` on `base` and the concrete conservation counterexample on `M1`.
- Independent 350-case grid and mutant counts match both the frozen contract and all three recorded interpreters (`oracle`, `evaluator`, `effect`).
- Within the admitted single-step domain, JavaScript safe-integer arithmetic matches unbounded integer arithmetic with no overflow or precision loss.

## 7. Claims the Evidence CANNOT Establish

1. **Trusted translation:** Translation from Forma source to SMT-LIB2, Lean 4, and Effect 4 TypeScript is trusted, not mechanically proved semantics-preserving.
2. **Single-step non-closure:** The admitted domain bounds a single transfer step (credit up to `2,000,000`) and does not establish closure under repeated transfers.
3. **In-memory host vs. production ledger properties:** The in-memory Effect host does not establish storage durability, crash recovery, concurrency isolation, idempotency, or authorization.
4. **Finite grammar vs. general synthesis:** M1 repair enumerates a fixed 3-candidate grammar `{(- n 1), n, (+ n 1)}` and does not establish general program synthesis.
5. **No comparative live-agent benchmark:** The evidence does not include a comparative live-agent trial and cannot establish comparative agent productivity or accuracy gains.
