# Comparing agent workflows over time

**Decision to make** — Which changes to Forma help an agent deliver correct business behavior with less time, context and rework? Keep two separate comparisons. Compare languages using the three file workflows. Compare interfaces while holding Forma fixed. Never pool the three Forma rows or select the best one after looking at results.

The [approval pilot](results/approval-v1/README.md), [batching pilot](results/batching-v1/README.md) and [scripts](README.md) cover approval, ledger repair and expense change. Ledger and expense have deterministic controls. The remaining tasks, enforced isolation, randomized scheduling and statistical baseline are proposed. Preserve the existing Forma-only benchmark and its historical scores.

## 1. Freeze the treatments

| Arm | Authoring and feedback | Primary comparison |
| --- | --- | --- |
| typescript | Source file, strict tsc, Node | Language baseline |
| clojure | Source file, JVM Clojure CLI | Language baseline |
| forma-cli | Source file, Forma check and run | Against both language baselines |
| forma-repl | Source file, persistent MCP repl tool only | Against Forma CLI |
| forma-mcp | Source file, MCP check and run only | Against Forma CLI and REPL |

All agents can read and edit task files. Keep one artifact format per language across interfaces. Hold the runtime and grading path fixed across Forma arms. A fresh process starts each trial. State may persist only inside a trial. Record interface assignment and actual use separately. A tool list in a prompt does not establish use.

For a later, separately labeled experiment add native Clojure REPL and TypeScript interactive evaluation, Forma terminal REPL, or Forma semantic MCP tools. Match the task and budget. The pilot compares one interactive Forma workflow with file workflows and cannot establish that interactivity is unique to Forma. Measure verification and semantic tools on tasks requiring evidence. Report whether a correct witness was found and replayed. Never award credit merely for using a particular tool.

## 2. Build one shared task pack

Write a single neutral brief per task plus a versioned language card giving entry point, available commands and comparable syntax help. Use independent expected values and JSON inputs/outputs. Adapters may translate representations but may not implement the business rule. Constrain integers to the common exact range, specify rounding, invalid inputs, missing versus null and error precedence. Keep library-heavy tasks separate from standard-library tasks.

| Task | Required deliverable | Hidden failure to detect |
| --- | --- | --- |
| Approval v1 | Return the approval code | Inclusive meal boundary and self-approval precedence |
| Ledger repair | Patch a transfer and give a failing input for the original | Lost cent, full-balance transfer, rejection mutating balances |
| Expense change | Compare two candidate rules, identify affected cases and supply a witness | Strict versus inclusive at $100 and unrelated finance behavior |
| Invoice | Compute per-line tax and totals in cents | Negative credits and rounding before summation |
| Shipment | Implement transitions for tagged states | Illegal exits from terminal states |
| Workflow planner | Return stable dependency order or a specified error | Ties, cycles and missing dependencies |

Use [existing Forma tasks](../agent/tasks/) as design inputs. Translate real behavior, dropping language-specific diagnostics and syntax from scoring. The Clojure spelling prelude in Forma is not a Clojure runtime. For the expense task keep the existing 32-input matrix and expected changed counts 3, 2, 1 and 0 as public controls. Hold out a second threshold and new identities. Validate witnesses by replaying both candidates. Require an explicit scope statement for sampled claims.

**Pack gate** — Two reviewers should independently derive expected outputs from the brief. Each of three reference implementations must pass the same fixtures. Every seeded fault must fail at least one named assertion. Validate the grader against timeouts, missing submissions and malformed outputs. Keep public examples distinct from private evaluation variants. Freeze an anchor pack, publish its digest and rotate a separate unseen pack to monitor memorization.

## 3. Run matched blocks

1. Pre-register the task IDs, pack and grader hashes, model identifier and settings, agent version, tool allowlists, prompt hashes, machine class, runtime versions, cache policy, order seed and budget. Record Forma git SHA and actual CLI digest separately. Use a clean process and empty chat per trial. Warm dependency caches and exclude setup from timing. Record provider cache reads.
2. Before model calls, run references, mutants and transport probes. For the REPL, define a function and call it in a second request. Verify a fresh session cannot see it. For typed tools require a successful check, a known diagnostic and a run. Exercise approval via the real agent client in a separate smoke block.
3. Run each task × model × repetition as one block with all five arms. Shuffle the starting order per task from a recorded seed, then rotate across five repeats so every arm occupies each position once. Execute sequentially with equal resources. Deny external search, other projects, hidden tests and alternative runtimes via isolated runners. Give the grader a fresh sandbox with no credentials. Retain only reviewed artifacts.
4. Start with a proposed ceiling of ten minutes and 50 agent turns per trial for the larger pack. Calibrate on disposable tasks, then freeze before collecting the baseline. Define a turn as one model response, independent of tool count. Enforce process-tree termination, context and spending caps before scheduling a paid batch. The current pilot only requests a 180-second process timeout.
5. Keep all attempts. Timeouts, invalid code and missing files count as failures. Label infrastructure faults separately, preserve the original row and rerun the whole matched block after repair. Report first-attempt completion alongside clean-block results. Never retry a genuine wrong answer to improve the score.

## 4. Publish measurements that survive reruns

One JSONL row per attempt should carry the manifest ID, task, variant, model, arm, repeat, order, attempt, parent retry, status, source hash, oracle score, regressed case IDs, witness validity, elapsed time, usage including cache reads, tool counts and failures. Keep process status, behavior and interface adherence independent. Store sanitized error categories and hashes. Do not publish local paths, secrets, hidden inputs or raw conversations.

- **Primary** — Fraction of trials passing every required behavior and regression check under budget, macro-averaged equally across tasks. Also show successful assigned-interface use and the fraction of agent-declared successes that fail a hidden regression. A 48-case task is one trial.
- **Secondary** — Show paired wins, ties and losses, median and p90 wall time, input, cached input and output tokens, and tool calls per solve. Report all-attempt budget consumption alongside success-only timing. Include cost only with a dated price table and all billable usage fields. Missing telemetry stays unknown.
- **Diagnostics** — Count repeated identical probes, semantic witnesses confirmed by replay, and failed validations followed by edits. Count distinct probes separately from tool invocations and shell processes. A single shell command can run many tests. Do not equate compiler failures with agent turns.
- **Uncertainty** — Pair by task, variant, repeat and model. For a sufficiently broad pack bootstrap paired differences by resampling tasks, then repeats within tasks. Report 95% intervals and raw counts. With six tasks treat estimates as descriptive and show every task. Avoid ranking from a single run or treating correlated input cases as independent trials.

## 5. Schedule and compare

| Cadence | Proposed scope | Model sessions |
| --- | --- | ---: |
| Every relevant PR | Replay reviewed snapshots, reference implementations and seeded mutants | 0 |
| Before a live sweep | One approval smoke block | 5 per model |
| Monthly or before a major release | Six tasks × five arms × five repeats | 150 per model |
| Investigate a regression | Same model and tasks, interleave saved and candidate Forma builds | 2 per affected Forma arm per task per repeat |

Keep live runs opt-in with an explicit budget. Saving a report should never launch a model. Compare two Forma builds under the same model and comparator versions. When changing models, rerun the previous toolchain alongside the new one. When a pack or grader changes, start a new series and run both on a shared anchor. Flag unpinned model drift and unmatched blocks. Never splice historical Forma-only results into the three-language baseline.

## 6. Implementation order

| Card | Owner area | Acceptance gate |
| --- | --- | --- |
| A | Task contracts and fixtures | Three references agree and seeded mutants fail for ledger and expense |
| B | Runner and isolation | Blocked tools, stale REPL state, forbidden file reads and timeouts are detected in controls |
| C | Telemetry and reports | Saved runs compare offline, including missing rows, retries and incompatible manifests |
| D | Additional tasks | Invoice, shipment and workflow pass the same parity gate |
| E | Baseline | Freeze the manifest, estimate cost from smoke runs, then run the approved matrix and archive the report |

A, B and C can proceed independently after agreeing on the row schema. Run D after A. Run E only after all four gates pass. The first decision after the pilot is whether agents can find a withheld regression and provide a replayable witness on ledger and expense tasks.
