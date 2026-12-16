# Does an agent batch independent probes?

**All four sessions batched.** On the same approval task as the [first pilot](../approval-v1/README.md), both structured MCP sessions used one call. Each REPL session used a definition and a vector of calls. The original pilot observed 15 and 8 tool calls respectively.

| Session in execution order | Task prompt | MCP requests | Probes | Score | Elapsed | Uncached input | Output |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| [check/run](plain-forma-mcp.lisp) | Plain | 1 | 7 | 48/48 | 14.77 s | 17,144 | 293 |
| [REPL](plain-forma-repl.lisp) | Plain | 2 | 8 | 48/48 | 38.27 s | 17,274 | 323 |
| [REPL](guided-forma-repl.lisp) | Guided | 2 | 8 | 48/48 | 18.06 s | 17,248 | 312 |
| [check/run](guided-forma-mcp.lisp) | Guided | 1 | 8 | 48/48 | 16.06 s | 17,132 | 288 |

The plain arms used the original task prompts with new tool descriptions. Guided arms also received a batching example in the user prompt. The extra hint saved no additional calls here. We inspected tool results and independently graded each file. The small sample, concurrent local tests, provider caching and lack of a concurrent old-build control mean we cannot attribute a speedup or isolate the cause. The slowest session used just two calls.

Recorded on macOS arm64, 2026-12-15 Pacific, with Codex CLI 0.177.1, requested model `gpt-6.3-astra` at low reasoning, Node 24.14.1, MCP SDK 1.32.2. Used the worktree build based on `61f4dfa8` after the tool description and text reply changes. Each trial used a fresh process and task directory. No native provers were used. These trials preceded automated revision tagging. [Telemetry](trials.json) includes the task prompt and submission hashes.

Replay the saved files and summarize the original usage from the repository root after [setup](../../README.md).

```sh
node bench/compare/score.mjs bench/compare/results/batching-v1/*.lisp
node bench/compare/report.mjs bench/compare/results/batching-v1/trials.json
```
