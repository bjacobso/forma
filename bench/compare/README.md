# Cold-agent language comparison

[First live results](results/approval-v1/README.md) · [Protocol and implementation plan](protocol.md) · [Existing Forma authoring benchmark](../agent/README.md)

One agent session writes one small expense policy in a fresh directory. All five arms deliver a file. Three use normal language tooling. The Forma MCP arms use either a persistent REPL or separate check and run calls to develop the file. This measures the workflow of producing a reusable artifact. A REPL-only conversation with no file would need a different grader.

## Replay the checked-in submissions offline

Use Node 24, pnpm 10.20, a JDK and the Clojure CLI. Run from the repo root. The first setup may download dependencies. The grader executes source code and must only receive files you have reviewed or isolated.

```sh
pnpm install --frozen-lockfile
pnpm turbo build --filter=@forma-language/forma
clojure -Srepro -M -e '(println (clojure-version))'
node bench/compare/score.mjs bench/compare/results/approval-v1/*.ts \
  bench/compare/results/approval-v1/*.clj bench/compare/results/approval-v1/*.lisp
```

Expect 48/48 for each file. This reruns the oracle against your current build. It cannot reproduce model timing or tool choices. Set absolute `FORMA_CLI` (JS entry) and `TSC` (executable) paths to use other builds.

## Collect new live trials

This step consumes Codex usage. Use an authenticated Codex CLI with the options in [pilot.mjs](pilot.mjs), a POSIX shell and a trusted Forma build with its MCP SDK installed. The pilot used Codex CLI 0.177.1. Set `MODEL` explicitly when comparing model versions. Use a new output directory for every block.

```sh
mkdir -p .context
out="$PWD/.context/approval-$(date -u +%Y%m%dT%H%M%SZ)"
MODEL=gpt-6.3-astra node bench/compare/pilot.mjs "$out" \
  forma-repl typescript forma-cli clojure forma-mcp
node bench/compare/summarize.mjs "$out"/*/ > "$out/summary.json"
```

Inspect each prompt, submission, stderr and event stream before grading. Confirm that the agent used the assigned interface, received successful results, tested boundaries and stayed in scope. A zero exit status alone missed two blocked MCP sessions in the pilot. After reviewing the files run `node bench/compare/score.mjs "$out"/*/policy.*`. Check for missing files separately. The grader exits nonzero for mismatches or evaluation failures.

The runner starts a fresh workspace-write session per arm, ignores user config and preapproves only the named Forma MCP tools for that arm. It requests a 180-second process timeout and stops the block on process failure. The shell restrictions in the prompt are advisory. Workspace-write permits reads outside the task. Use a disposable environment with no unrelated credentials or source for untrusted runs. Raw logs and temporary workspaces can contain private information. Keep them local and remove them after review. The summarizer emits counts, usage and hashes, never the transcript. Inspect summaries before sharing.

The five arm names are also the order arguments. For a single fresh REPL session pass just `forma-repl`. Existing `bench/agent` CLI repair metrics and historical scores stay separate.

## Compare prompts and harder tasks

See the [batching pilot](results/batching-v1/README.md). Select `TASK=approval` (default), `ledger` or `expense` and `VARIANT=plain` (default) or `guided`. Both variants see the same tool descriptions. Guided prompts also suggest batching. To isolate a description change, run identical plain prompts against both builds with the same agent version and model.

| Task | Deliverable and grader |
| --- | --- |
| approval | Function only. The original 48 cases are unchanged. |
| ledger | Repair a debit/credit projection and supply a conservation counterexample. Replay the two projections on the defective starter and the submission, plus 88 independent checks on the repair. |
| expense | Implement three versions. Return four counts over the public 32 inputs and a witness. Check 264 calls including self-approval, finance and additional amounts, then replay the two candidate outcomes on the witness. |

Run `node --test bench/compare/controls.test.mjs` for offline references, mutants, false witnesses and reporting tests. These require all three language runtimes. Live runs are optional and consume model usage. Use a clean build and a fresh directory per task and repetition. The example starts ten sessions.

```sh
mkdir -p .context
block=$(mktemp -d "$PWD/.context/ledger-XXXXXX")
TASK=ledger VARIANT=plain node bench/compare/pilot.mjs "$block/plain" \
  typescript clojure forma-cli forma-mcp forma-repl
TASK=ledger VARIANT=guided node bench/compare/pilot.mjs "$block/guided" \
  forma-repl forma-mcp forma-cli clojure typescript
```

After inspecting the submissions, including `answer.json` for ledger and expense, run the following. Only the first command executes agent code. Manual grading with `score.mjs` needs the same `TASK` as the run. The summary command reads it from the trial metadata.

```sh
node bench/compare/summarize.mjs --grade-reviewed "$block"/*/*/ > "$block/results.json"
node bench/compare/report.mjs "$block/results.json"
```

The report groups matching prompts, arms, models, tasks, variants, checkout revisions, Node and agent versions. Use separate result files for different toolchains, dirty builds and grading versions. Review tool adherence separately from artifact correctness. Inspect stderr for setup errors before interpreting a failed grade. Missing submissions fail. Time and tokens from all attempts, including failures, are divided by the number of correct submissions. Missing usage or zero solves produces null for the affected metric.

Optional `PRICES` accepts a JSON object with the exact `model`, a `date`, and numeric `input`, `cached`, `output` USD rates per million tokens. Supply documented rates for the provider being tested. Estimated cost is omitted when cache-write accounting is unavailable or nonzero. Subscription usage is not an API invoice.
