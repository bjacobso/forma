# Self-hosting Forma — the compiler as the first prelude

**16 December 2026 · sketch against `47dea96b` · proposed changes only, nothing here is implemented**

## At a glance

**The end state.** The Forma compiler is a Forma program. TypeScript shrinks from about 102k lines in `packages/core` to a trusted base of a few thousand: a kernel checker, a runtime and a host ABI. Core Forma's own typing rules for `if`, `let`, `fn` and `match` are forms defined through the mechanism preludes already use for `entity` and `endpoint`.

**What it gets us.**

| Gain | Why it follows |
|---|---|
| Proof of the README's claim | If the form mechanism can express Forma's own rules, it can express a domain's. If it cannot, we learn where it falls short. |
| A small definition of correctness | Only the kernel decides what is well typed. A bug in the self-hosted checker produces a rejected elaboration, not an accepted ill-typed program. |
| A portable implementation | Once the base is small it can be reimplemented in another language. That is where a native or Wasm target becomes cheap (section 4). |
| Compiler extensions in Forma | Prelude authors write hooks, emitters and analyses in the language they are extending, not in TypeScript against `PreludeSdk`. |
| Forma's tooling applied to Forma | The content-addressed store, bounded verification and semantic comparison can be pointed at compiler passes. |

**What it costs.** A fast backend has to exist first, the language has to hold still long enough to carry 100k lines of itself, and the TypeScript API that hosts embed today changes shape. Section 5 lists these.

**Recommendation.** Do steps 1 to 4 below. They are useful without the rest, and step 4 is the experiment that tells us whether steps 5 to 9 are worth doing.

## 1. Where we are

Sizes are non-test TypeScript lines under `packages/core/src` at `47dea96b`.

| Area | Lines | Notes |
|---|---|---|
| `type/` | 22,196 | HM inference, effects, rows, GADTs, typed macros, lowering |
| `descriptor/` | 13,828 | Form descriptors, bootstrap, elaboration |
| `mechanics/` | 11,477 | Effect projection, Effect TypeScript emit, in-process runner |
| `store/` | 9,835 | Content-addressed definitions and queries |
| `modules/`, `surface/` | 8,522 | Module graph, surface normalization |
| `evaluator/`, `vm/` | 6,598 | Tree evaluator and bytecode VM (41 opcodes, `vm.ts` is 1,311 lines) |
| `kernel/` | 2,480 | Independent zero-inference checker (RFC 0022 stage 1) |
| `reader/` | 2,215 | Lossless reader |
| `builtins/` | 1,708 | Arithmetic, collections, strings, meta |

Forma written in Forma today: `preludes/kernel.lisp` (104 lines of control-flow macros) and `preludes/compiler.lisp` (43 lines of projection helpers). The other ~6,800 lines of `.lisp` are domain vocabulary.

Three facts shape the plan:

- **The kernel exists but is not on the path.** `checkKernelModule` and `elaborateToKernelModule` are called only from tests (`packages/core/test/kernel/`, `frontier-integration.test.ts`). No shipped check runs through it.
- **There is no JavaScript backend for ordinary Forma.** Code runs on the VM or the tree evaluator. Effect TypeScript emit covers declared Effect programs, not general compiler-shaped code. RFC 0003 plans an evidence-passing JS backend (stage 3) and a Perceus native/Wasm backend (stage 4); neither is started.
- **Bytecode is in-memory only.** A chunk's constant pool holds live `KValue` and `SExpr` objects. I found no serialized chunk format in `vm/`.

## 2. The trusted base

What stays outside Forma when this is finished:

| Piece | Today | Role |
|---|---|---|
| Kernel checker | `kernel/` (2.5k) | Checks fully annotated core terms. No inference, no expansion, no user code. |
| Runtime | `vm/vm.ts` (1.3k) plus primitive builtins | Executes compiled Forma, including the compiler. |
| Host ABI | part of `packages/host` | Values in and out, host calls, step limits, capability grants. |
| Seed | does not exist | A checked-in compiled image of the compiler, used to build the next one. |

Everything else is Forma source compiled by the previous seed. CI checks the fixpoint: the compiler built by the seed, used to build itself again, reproduces the same image byte for byte.

## 3. Steps

Each step lists what moves, what has to be true first, and the gate that says it worked. Steps 1 to 4 need no new backend.

### Step 1 · Put the kernel on the path

Run every accepted program's elaboration through `checkKernelModule` in the real pipeline. This is RFC 0022 stage 1's gate and nothing about self-hosting is sound without it.

- **Gate:** every conformance fixture's elaboration is kernel-accepted; a set of deliberately corrupted elaborations is rejected; analysis latency stays within an agreed budget.
- **Gets us:** an honest answer to "was this kernel-checked?" for every artifact, independent of everything below.

### Step 2 · Standard library in Forma

Move builtins that are not primitive out of `builtins/` into a Forma library: collection helpers, string helpers, most of `control`. Keep arithmetic, comparison and raw data access as primitives.

- **Gate:** stored goldens byte-identical; the primitive list is written down and each entry has a reason.
- **Gets us:** the first sizeable body of typed Forma (I'd guess 1–2k lines) and a named primitive set, which is the runtime's contract in section 4.

### Step 3 · The surface as a library

RFC 0021's "Forma's surface as the first language": re-express `normalizeCoreProgram`'s sugar as syntax forms and macros in a `forma/core` library. That covers `define` with parameters, destructuring `fn` and `let`, `macro` patterns, and `type`, `class` and `error` declarations. RFC 0021 is currently deferred; this step un-parks its stages 3 and 4 only.

- **Gate:** RFC 0021's own gate, byte-identical goldens with the surface loaded from `.lisp`.
- **Gets us:** `surface/` (4.2k) mostly gone, and the precondition for other dialect surfaces.

### Step 4 · Core typing rules as forms

The experiment the rest depends on. Build RFC 0022 stage 2's elaborator API (`check`, `infer`, `fresh`, `unify`, `report`, `emit`) and reimplement one core construct on it as a prelude form, with its output kernel-checked. Start with `if`, then `let`, then `match`, which exercises GADT refinement and scoped type equations.

- **Gate:** goldens byte-identical with the rule loaded from `.lisp`; a fixture where a lying `:type` hook is rejected with `kernel/rejected-elaboration`; hover and diagnostics unchanged at author spans.
- **Gets us:** evidence for or against the programmable-type-system claim, at the cost of one construct. If `match` cannot be written this way, stop here and fix the form mechanism.
- **Open:** I have not measured how far today's `:types` / `:scope` / `:check` / `:type` hooks are from expressing `match`. That is the first thing to find out.

### Step 5 · A fast backend

A Forma-to-JavaScript emitter for general code, so a compiler written in Forma can run at editor speed. RFC 0003 stage 3 (evidence-passing JS) is the planned shape. The VM stays as the checked-evaluation runtime for untrusted source (RFC 0012), where step limits and pauses matter more than speed.

- **Gate:** the conformance corpus agrees between VM and emitted JS under the comparison method in [one-runtime](one-runtime.md); a compiler-shaped benchmark (the step 2 library plus the step 4 rules over the example corpus) runs within an agreed multiple of the TypeScript implementation.
- **Gets us:** the ability to do everything after this. Also useful by itself for anyone running Forma outside Effect.

### Step 6 · Tooling in Forma

Formatter, completion, semantic tokens, diagnostic rendering, tests (RFC 0015). These are pure functions over syntax and types, with clear goldens and no bootstrap risk.

- **Gate:** existing formatter and editor goldens byte-identical; language-server latency within budget.
- **Gets us:** about 5k lines moved and a real test of Forma's diagnostics on a mid-sized Forma codebase.

### Step 7 · Lowering, VM compiler and expander

`type/lower-*.ts`, `vm/compile-*.ts` and `expander/`. From here the build needs a seed.

- **Gate:** the seed and fixpoint check run in CI; bytecode or JS emitted by the Forma compiler is byte-identical to the TypeScript compiler's on the conformance corpus.
- **Gets us:** the first true bootstrap, and a serialized image format, which section 4 needs.

### Step 8 · Inference and effect checking

The remaining ~20k lines of `type/`: unification, generalization, rows, effect sets, typeclasses, linearity, information flow. With step 4 done, much of this is the elaborator API's implementation plus one form per construct.

- **Gate:** the TypeScript and Forma checkers run side by side over the conformance corpus and every example, with identical verdicts, types and diagnostics, for a sustained period before the TypeScript one is deleted. The architecture audit's checker-law probes pass on both.
- **Gets us:** the type system becomes ordinary library code that profiles (RFC 0022) can replace.

### Step 9 · Reader, descriptors, modules, store

The long tail, about 40k lines. The reader is last because its losslessness and provenance are subtle and a bug there corrupts everything downstream.

- **Gate:** fixpoint holds with no TypeScript in the compile path except the base in section 2.
- **Gets us:** the end state.

## 4. A native base and a Wasm target

Yes, and this is the strongest practical argument for the whole plan. There are two different things it could mean.

**A. Reimplement the base natively.** Once the base is the kernel, a VM and an ABI (around 5–8k lines by my estimate), rewriting it in Rust or Zig is a project of weeks, not a rewrite of the language. Compile that to native and to Wasm, load the compiler image, and Forma runs anywhere one of those runs.

- The same compiler binary serves the CLI (native), the playground and Workers (Wasm), and embedding from Python, Go or the JVM through a Wasm runtime.
- The TypeScript package becomes one host binding over the base instead of the implementation.
- The kernel is small enough to audit, fuzz, or eventually verify in one language.
- It needs a specified, versioned image format and a pinned primitive set. Steps 2 and 7 produce both.

**B. Emit Wasm from core terms.** A backend that lowers checked core terms to Wasm directly, with no VM. This is RFC 0003 stage 4 (Perceus reference counting and in-place reuse). It is a compiler backend project with its own research risk around effect handlers, and it does not depend on self-hosting at all.

A is the one self-hosting unlocks, and I'd do it before B. Caveats:

- **Speed is not guaranteed.** A bytecode VM in Wasm can be slower than JavaScript emitted by step 5 and optimized by V8. A native base buys portability and one trusted artifact first, raw speed second.
- **The boundary has a cost.** Every host call marshals values across the ABI. Hosts that make many small calls will feel it.
- **Effect stays JavaScript.** Effect TypeScript emit is a compile target and is unaffected. The in-process runner (`mechanics/effect-runner.ts`) is tied to the JavaScript host and would remain a host-side component.
- **TypeScript hooks need a path.** Preludes with TypeScript emit hooks or `PreludeSdk` code either move to Forma or call across the ABI.
- **RFC 0022's rule applies.** A backend needs a concrete consumer and a conformance target. For A, the consumer could be a single-binary CLI with no Node dependency.

## 5. Risks

- **Churn.** Forma is pre-alpha. After step 7 every breaking language change also breaks the compiler, and has to be staged through the seed. This is the usual cost of bootstrapping and it slows language experiments.
- **Bootstrap hygiene.** A checked-in binary seed is opaque. Keeping the TypeScript compiler able to rebuild the seed from source, at least until step 9, avoids trusting an image nobody can reproduce.
- **Diagnostics at scale.** Forma has not yet type-checked a 100k-line Forma program. Error quality, check latency and memory at that size are unknown.
- **The embedding API.** `PreludeSdk`, descriptors and the host contract are TypeScript APIs today. Each step that moves an area changes what hosts import. With no compatibility promise this is allowed, but the onboarded-world loop still has to pass at each step.
- **Two implementations in flight.** Steps 7 to 9 run old and new side by side. Each parallel period needs an end date and a deletion test, or it becomes permanent.

## 6. What I'd do next

1. Step 1, because it is already specified by RFC 0022 and everything else leans on it.
2. A one-week spike on step 4 with `if` and `match`, to learn how far the form mechanism is from expressing a real core rule.
3. Decide on steps 5 to 9 from what the spike shows. If `match` falls out cleanly, the ambitious version is credible. If it needs a different elaborator API, that is the more important thing to design.
