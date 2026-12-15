# RFC 0034: Standalone native `forma` CLI binary

| | |
| --- | --- |
| Status | Implemented (`cli-static.ts`, `scripts/build-binary.mjs` with `node-sea` default and experimental `perry` target, `scripts/build-binary.test.mjs`) |
| Created | 2026-12-15 |
| Scope | Static-import CLI entry point, standalone executable build pipeline (`node-sea` and `perry`), Wave 0 Perry AOT probe against `@forma-language/core` + `effect@4.1.1`, real binary size and cold-start latency measurements |
| Direction | Ship a zero-`node_modules` standalone `forma` executable via Node 24 Single Executable Applications (`node-sea`) today while keeping Perry AOT wired as an experimental target as its incremental compile times mature |

## Summary

Today, installing `forma` requires Node.js >= 22.19 and an npm/pnpm install that resolves `effect` and loads hundreds of unbundled ESM files from `node_modules` on every invocation (`248 ms` p50 just for `forma version`).

This RFC introduces:

1. **`packages/host/src/cli-static.ts`**: a static-import CLI entry point with zero dynamic `import()` calls to optional peer packages (`@modelcontextprotocol/sdk`, `vscode-languageserver`). All core CLI commands (`check`, `run`, `test`, `fmt`, `repl`, `describe`, `explain`, `prelude check`, `bundle-prelude`, `schema`, `store`, `file`, `request`, `daemon`, `abi-schema`, `add`/`update`/`verify`/`vendor`, `version`, `help`) work identically; invoking `mcp` or `lsp` prints an actionable message directing users to the npm distribution with the required peer package.
2. **`scripts/build-binary.mjs`**: a zero-new-dependency build script supporting `--target auto|node-sea|perry` and `--out <path>`:
   - `--target node-sea` (default for `auto`): bundles `packages/host/dist/cli-static.mjs` into a single CJS file via the repository's existing `tsdown` bundler, generates a Node 24 SEA blob with `useCodeCache: true`, and injects it into a copy of `process.execPath` (using a self-contained Mach-O 64-bit `NODE_SEA` segment injector + ad-hoc `codesign` on macOS, or `postject`/`objcopy` on Linux).
   - `--target perry` (experimental): compiles `packages/host/dist/cli-static.mjs` ahead-of-time via Perry (`perry compile`).
3. **`scripts/build-binary.test.mjs`**: an end-to-end `node:test` suite that builds the standalone binary into a temp directory and exercises `version`, `help`, `check`, `run`, `test`, `fmt`, `explain`, `describe`, and optional-peer errors (`mcp`, `lsp`) from a separate empty working directory with **zero `node_modules/`**.

## Wave 0: Falsifiable Perry AOT Probe

Before choosing the default standalone packaging target, we ran a falsifiable probe of [Perry](https://github.com/PerryTS/perry) (`v0.5.1665`, prebuilt `perry-macos-aarch64.tar.gz`, in-process LLVM 22.1.8 backend) on macOS arm64 against `effect@4.1.1` and `@forma-language/core`.

### Probe 1: `effect@4.1.1` `Effect.gen` fiber runtime

Harness (`.context/perry-spike/effect-gen-probe.ts`, untracked scratch):

```ts
import { Effect } from "effect";

const program = Effect.gen(function* () {
  const a = yield* Effect.succeed(1);
  const b = yield* Effect.succeed(2);
  return a + b;
});

console.log(Effect.runSync(program));
```

Command:

```sh
perry compile .context/perry-spike/effect-gen-probe.ts -o .context/perry-spike/effect-gen-bin
```

Result: **PASS**.

- Modules lowered: **196/196 native** (0 JavaScript fallback, 52 pruned as unreferenced side-effect-free re-exports).
- Compile time: **1m 15s**.
- Binary size: **37.3 MiB**.
- Runtime output: `3` (exit 0).
- Cold-start latency (N=25, 1 warm-up): **24.6 ms p50** / **26.1 ms p95** (min 24.1 ms, max 26.6 ms).

### Probe 2: `@forma-language/core` (`parse`, `typecheck`, `evaluate`)

Harness (`.context/perry-spike/probe.ts`, untracked scratch):

```ts
import { Engine } from "@forma-language/core";

const source = "(+ 1 2)";
const parsed = Engine.parse({ source, sourceId: "probe.lisp" });
const checked = Engine.typecheck({ source, sourceId: "probe.lisp" });
const bad = Engine.typecheck({ source: '(+ 1 "bad")', sourceId: "bad.lisp" });

async function main() {
  const evaluated = await Engine.evaluate({ source, sourceId: "probe.lisp" });
  console.log(JSON.stringify({
    parseDiags: parsed.diagnostics.length,
    checkDiags: checked.diagnostics.length,
    badCheckDiags: bad.diagnostics.length,
    badCode: bad.diagnostics[0]?.code,
    evalDiags: evaluated.diagnostics.length,
    printed: evaluated.printed,
  }));
}

main();
```

Command:

```sh
perry compile .context/perry-spike/probe.ts -o .context/perry-spike/probe-bin
```

Result: **PASS** (bit-for-bit identical output to Node 24).

- Modules lowered: **452/452 native** (0 JavaScript fallback, 51 pruned).
- Compile time: **8m 15s** cold; **7m 22s** on a 1-line edit to `probe.ts` (whole-program facts took 34–49s and LLVM codegen re-ran across large typechecker modules: `type/infer-effect.mjs` 4.2 min, `type/assign.mjs` 4.0 min, `type/infer-core.mjs` 2.5 min, `type/check-expr.mjs` 1.9 min).
- Binary size: **94.7 MiB**.
- Runtime output (Perry native binary and Node 24 both printed):
  ```json
  {"parseDiags":0,"checkDiags":0,"badCheckDiags":1,"badCode":"typecheck/type-mismatch","evalDiags":0,"printed":"3"}
  ```
- Cold-start latency (N=25, 1 warm-up): **49.8 ms p50** / **53.5 ms p95** (min 47.0 ms, max 55.8 ms).

### Wave 0 Takeaway

Perry v0.5.1665 **can** AOT-compile `effect@4.1.1` (`Effect.gen`) and the full `@forma-language/core` parser, HM typechecker, and VM to native arm64 machine code with zero JavaScript fallback and exact semantic parity on the probe. However, its **7–8 minute compile time** (including on single-line incremental edits) and **94.7 MiB** binary size for `@forma-language/core` alone make it unsuitable as the default local/CI build target today, whereas Node 24 SEA builds the full CLI in **1.6 seconds** with comparable cold-start latency.

## Measured Benchmarks (macOS arm64)

All measurements were collected on macOS arm64 (`Node v24.14.1`, `Bun 1.4.0`, `Perry 0.5.1665`) against the same sample program:

```lisp
(: inc (-> Int Int))
(define inc [x] (+ x 1))
(inc 41)
```

Methodology: 1 warm-up invocation (to clear first-execution macOS AMFI/codesign verification) followed by N=25 sequential `spawnSync` process invocations.

### Build Time & Binary Size

| Target | Entry | Build time | Binary size | Notes |
| --- | --- | --- | --- | --- |
| `node packages/host/dist/cli.mjs` | Unbundled ESM + `node_modules` | — | Requires Node 24 + `node_modules` | Baseline npm CLI |
| **Node 24 SEA (`--target node-sea`)** | `cli-static.mjs` (3.43 MiB CJS bundle) | **1.6 s** (`1613 ms`) | **117.6 MiB** (`123,266,400 B`) | Built with `useCodeCache: true`; zero extra deps |
| Bun 1.4.0 `--compile` (reference) | `cli-static.mjs` | **0.36 s** | **64.6 MiB** | Required `codesign --sign - --force` on macOS arm64 (otherwise `SIGKILL` / exit 137) |
| Perry 0.5.1665 (`--target perry`) | Core probe (`probe.ts`, 452 modules) | **8m 15s** cold / **7m 22s** edit | **94.7 MiB** | Native arm64 AOT via LLVM 22.1.8; no JS engine |

### Cold-Start Process Latency (p50 / p95, milliseconds)

| Command | `node dist/cli.mjs` | **Node 24 SEA** | Speedup vs Node ESM | Bun 1.4.0 `--compile` |
| --- | --- | --- | --- | --- |
| `forma version` | 248.1 / 266.5 ms | **53.1 / 54.9 ms** | **4.67x** | 79.2 / 90.7 ms |
| `forma check prog.lisp` | 277.0 / 300.5 ms | **75.1 / 80.4 ms** | **3.69x** | 131.3 / 157.6 ms |
| `forma run prog.lisp` | 277.6 / 387.6 ms | **79.8 / 87.5 ms** | **3.48x** | 125.4 / 130.7 ms |

For comparison, the Perry AOT core probe binary (`parse` + 2× `typecheck` + `evaluate` in one process, without CLI/host startup) measured **49.8 ms p50 / 53.5 ms p95**.

The main reason Node 24 SEA beats both unbundled Node ESM (by 3.5–4.7x) and Bun `--compile` (by 1.5–1.7x) is that bundling into a single CJS module eliminates ~450 ESM file stats/parses, and Node 24 SEA's `useCodeCache: true` embeds pre-compiled V8 bytecode directly in the binary.

## Tradeoffs: Node 24 SEA vs Perry vs Bun `--compile`

| Dimension | Node 24 SEA (`--target node-sea`) | Perry (`--target perry`) | Bun `--compile` |
| --- | --- | --- | --- |
| **Runtime parity** | 100% Node 24 (identical to `packages/host` tests) | AOT-compiled subset + Perry stdlib; full CLI untested | JSC + Bun Node-compat layer (minor divergence risk) |
| **Build speed** | **1.6 s** | 7–8+ minutes | **0.36 s** |
| **Cold-start (`check`)** | **75.1 ms p50** | ~50 ms (core probe only) | 131.3 ms p50 |
| **Binary size** | 117.6 MiB | ~95+ MiB | **64.6 MiB** |
| **Extra build toolchains** | **None** (uses existing Node 24 + `tsdown`) | Requires Perry release binary (~350 MB tarball) | Requires Bun runtime |
| **Cross-compilation** | Native per-OS CI runner (no cross-compile for V8 code cache) | Built-in cross-target archives | Built-in `--target=bun-*` |
| **Distribution readiness** | Ready today for GitHub Releases / Homebrew | Experimental; watch incremental codegen improvements | Viable alternative if binary size < 70 MiB is prioritized |

## Architecture Details

### Static CLI Entry Point (`packages/host/src/cli-static.ts`)

- Exports `runStaticCli(argv)` and invokes it without top-level `await` so it bundles cleanly to both ESM and CJS (`format: "cjs"` required by Node 24 SEA).
- Contains zero dynamic `import()` calls, keeping `@modelcontextprotocol/sdk` and `vscode-languageserver` completely out of the standalone bundle graph.
- Invoking `mcp` or `lsp` writes a clear message to `stderr` with the exact `npm install` command and exits with status `1`.

### Mach-O 64-bit SEA Injection (`scripts/build-binary.mjs`)

Node 24.14.1 ships `--experimental-sea-config` to produce the SEA blob, while blob injection typically requires external `postject`. To keep `scripts/build-binary.mjs` dependency-free:

- On **macOS (arm64 and x86_64)**, `build-binary.mjs` strips the existing signature (`codesign --remove-signature`), inserts a read-only `LC_SEGMENT_64` named `NODE_SEA` (containing section `__NODE_SEA_BLOB`) immediately before `__LINKEDIT`, shifts `__LINKEDIT` and all linkedit-relative load command offsets (`LC_SYMTAB`, `LC_DYSYMTAB`, `LC_DYLD_CHAINED_FIXUPS`, `LC_DYLD_EXPORTS_TRIE`, `LC_FUNCTION_STARTS`, `LC_DATA_IN_CODE`, `LC_DYLD_INFO*`), flips the `NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2:0` sentinel to `:1`, and applies an ad-hoc signature (`codesign --sign -`).
- On **Linux**, `build-binary.mjs` delegates to `postject` if on `PATH`, or falls back to `objcopy --add-section NODE_SEA_BLOB=...` plus fuse flipping.

## Claims Not Established

1. **Full CLI compilation under Perry**: Wave 0 verified `effect@4.1.1` (`Effect.gen`) and `@forma-language/core` (`Engine.parse`, `Engine.typecheck`, `Engine.evaluate`) under Perry v0.5.1665. Compiling the full `packages/host/dist/cli-static.mjs` (including `node:fs`, `node:readline`, `node:zlib`, store transactions, and all CLI subcommands) through Perry was **not** run in this PR due to the ~8+ minute per-compile cost; `--target perry` is therefore explicitly marked experimental.
2. **Linux and Windows CI verification**: The Node 24 SEA build and 9-test zero-`node_modules` smoke suite were verified on **macOS arm64** only. The Linux ELF (`postject`/`objcopy`) path is implemented but not yet exercised on a Linux runner, and Windows PE injection is not implemented in `build-binary.mjs`.
3. **Code-signing and notarization for distribution**: Ad-hoc `codesign --sign -` runs locally on macOS arm64, but public macOS distribution (Homebrew / GitHub Releases) requires Developer ID signing and Apple notarization, which are out of scope for this RFC.
4. **Cross-architecture binary size reduction**: Node 24 SEA embeds the full Node 24 binary (~114 MiB before the 3.4 MiB bundle + V8 code cache). Stripping unused Node subsystems or adopting Node 25.5+'s built-in `--build-sea` flag was not tested.
5. **REPL and store subcommands in the smoke suite**: `scripts/build-binary.test.mjs` verifies `version`, `help`, `check`, `run`, `test`, `fmt`, `explain`, `describe`, `mcp`, and `lsp`; interactive `repl`, `daemon`, `bundle-prelude`, `prelude check`, `schema`, and `store` are wired into `cli-static.ts` via the same shared modules as `cli.ts` but are not individually asserted in `build-binary.test.mjs`.
