# Approval v1 · First live pilot

**All five workflows produced correct code.** Every submission passed the same 48 cases. The three Forma files have identical bytes. This task is useful as a smoke test and too easy to rank languages. The most useful difference was how agents tested their work.

[Replay or run again](../../README.md) · [Seven attempts in execution order](trials.json) · [Exact prompts and tool settings](../../pilot.mjs) · [Scorer](../../score.mjs)

| Workflow and source | Score | Wall time | Input tokens | Cached input | Output tokens | Observed tests |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| [TypeScript](typescript.ts) | 48/48 | 12.87 s | 33,384 | 16,532 | 292 | Strict check and eight assertions in Node |
| [Clojure](clojure.clj) | 48/48 | 10.61 s | 33,326 | 16,514 | 275 | Eight assertions in one JVM |
| [Forma CLI](forma-cli.lisp) | 48/48 | 14.97 s | 50,309 | 33,313 | 300 | One check and eight separate CLI runs |
| [Forma MCP REPL](forma-repl.lisp) | 48/48 | 14.45 s | 67,731 | 50,480 | 304 | One definition and seven calls in one session |
| [Forma MCP check/run](forma-mcp.lisp) | 48/48 | 22.43 s | 102,604 | 85,142 | 423 | One check and fourteen runs over seven distinct inputs |

## What happened

- The structured MCP agent sent each test twice with identical arguments. The REPL reused its definition. Argument hashes in the final two rows of the JSON let reviewers count duplicates. These are observed agent choices. Neither interface requires one request per case.
- Cached tokens are included in input. Subtracting cached input gives **16,812–17,462** uncached tokens across the five completed workflows. Raw input alone would exaggerate the difference. Counts include agent infrastructure and repeated context. Wall time covers the Codex process including tools and excludes external grading. No price estimate.
- The first block ran REPL, TypeScript, Forma CLI, Clojure, then structured MCP. Interactive approval was unavailable in both MCP sessions. All five attempted MCP calls were cancelled despite both agents exiting successfully. The first block therefore completed **3/5** assigned workflows. Both blocked submissions still passed the oracle. Their hashes match the corresponding reruns.
- We scoped noninteractive approval to the named Forma tools and reran only those two arms in fresh sessions, REPL first. Both succeeded. The table combines the three original code arms with these two retries. Across all attempts **5/7** exercised the requested workflow and **7/7** produced passing code. This is a setup pilot with one usable observation per arm, no randomization and a mid-run configuration change.
- Next test whether duplicates persist when all workflows receive the same instruction to batch probes. Keep that intervention separate from spontaneous tool use. Add a change-analysis task where a missed boundary causes an observable regression.

## Task and controls

An expense is blocked for self-approval (9), otherwise requires finance above $2,500 (3), otherwise requires a manager for meals at or above $100 or other expenses above $500 (1), otherwise needs no approval (0). Inputs are integer cents and two booleans. The grader crossed twelve amounts with both booleans, covering the edges and precedence. It checked returned values after the session ended. The cases were withheld from prompts, with no enforced read isolation. A deliberate change from inclusive to strict at the meal threshold scored 47/48, failing exactly the $100 meal without self-approval.

Recorded 2026-12-15 Pacific on macOS arm64. Codex CLI 0.177.1, requested model `gpt-6.3-astra`, low reasoning, fresh ephemeral sessions, default provider caching. Node 24.14.1, TypeScript 6.0.3, Clojure 1.12.6, OpenJDK 23.0.1, Forma engine 0.12.0 built at `3ecb20c2`, MCP SDK 1.32.2. The benchmark branch started at `61f4dfa8` after the package version bump. The model alias is not an immutable provider snapshot. Forma received a short syntax example. All arms received the same policy and file requirement. No Lean, Z3, semantic extensions or native Clojure REPL were used.
