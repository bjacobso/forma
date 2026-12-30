---
title: Forma
titleTemplate: false
description: Forma is a programmable type system and semantic engine for Lisp. Define domain keywords as library code, track failures and capabilities in the type, interrogate behavioral changes, and compile to Effect TypeScript or typed IR.
sidebar: false
aside: false
pageClass: forma-plain
formaBlocks: continued
---

<script setup>
import experiment from "./snippets/home/library-experiment.json";
</script>

<p class="lp-eyebrow"><span>Pre-alpha · @forma-language/forma</span> · this page is a live <code>.forma.md</code> program</p>

# A programmable type system for Lisp.

**Forma** is a typed Lisp and semantic engine where **domain keywords are library code**. Write a 25-line prelude to give your application its own checked syntax, lexical scoping, diagnostics, and machine-applicable repairs. Track every value, failure, and external capability in one Hindley–Milner + Effect type checker—then compile to idiomatic **[Effect TypeScript](/effect)**, canonical typed IR, or experimental native **[Blood](/targets)**.

<div class="lp-actions">
  <a class="lp-btn lp-btn--primary" href="/playground" target="_self">Open the playground <span aria-hidden="true">→</span></a>
  <a class="lp-btn" href="/authoring">Get started</a>
  <a class="lp-btn" href="/effect">Forma for Effect</a>
  <a class="lp-btn" href="/preludes/">Preludes</a>
</div>

Every code block below runs the real Forma checker in your browser—hover any symbol to inspect its inferred type, or edit a value to watch diagnostics update live. And because Markdown is a first-class Forma source format, `forma check docs/index.md` checks this entire webpage from top to bottom.

## 1. Keywords are library code {#keywords-are-library-code}

Most languages keep syntax and typing rules locked inside the compiler; everything you add is a runtime function or an unchecked schema. Forma lets an ordinary library—a [**prelude**](/preludes/explained)—declare **typed forms** with the same standing as built-in keywords.

Here is an entire compliance vocabulary in 24 lines. It teaches the compiler a new keyword, `requirement`, including its slot types, what names it binds (`Declares`), the typed IR it produces (`RequirementIR`), a domain diagnostic with an automatic `:repair`, and executable `:examples` / `:rejects` self-tests:

```forma
(type DocumentKey (Union "irs.w-4-2026" "client.site-safety"))
(type RequirementIR {:kind "Requirement" :name Symbol :document DocumentKey :assignee String})

(form (requirement name {:keys [document assignee]})
  "Declare one document a placement owes, and who completes it."
  :examples [[(requirement tax :document "irs.w-4-2026" :assignee "employee")]]
  :rejects [
    ["(requirement bad :document \"irs.w-4-2026\" :assignee \"\")"
     :onboarding/empty-assignee
     :repair "Set assignee to \"employee\""
     :becomes "(requirement bad :document \"irs.w-4-2026\" :assignee \"employee\")"]
  ]
  :types {:name (Declares Requirement) :document DocumentKey :assignee String}
  :ir RequirementIR
  :check (fn [{:keys [assignee]}]
    (if (= assignee "")
      [(diag/error :code :onboarding/empty-assignee
         :slot :assignee
         :message "a requirement needs someone to complete it"
         :repair {:title "Set assignee to \"employee\""
                  :confidence :safe
                  :edits [{:at :assignee :new-text "\"employee\""}]})]
      []))
  {:kind "Requirement" :name name :document document :assignee assignee})
```

<!-- #region read -->
Because this document is checked continuously from top to bottom, `requirement` is already in scope for the next block. You can read an account's compliance rules without knowing Forma:

```forma
(requirement tax-withholding :document "irs.w-4-2026" :assignee "employee")
(requirement site-safety :document "client.site-safety" :assignee "employee")
```
<!-- #endregion read -->

Try changing `"employee"` to `""` directly in the block above—the library's own `:onboarding/empty-assignee` error fires at that exact slot. Or edit the language and the program side by side below:

<WorkbenchEmbed :src="experiment.embedHref" :href="experiment.href" title="A compliance library and an account in the playground" />

Change `"irs.w-4-2026"` to `"irs.w-4-2027"` in `prelude.lisp`, then switch to `example.lisp`: the account now fails at its authored line without a single character of it changing. Open the **Result** tab to see what reaches your runtime—plain typed records (`RequirementIR`). No Forma runtime is required in production.

Nothing in the compiler knows about staffing. The same `form` mechanism builds the [prelude catalog](/preludes/): [HTTP APIs](/effect/http-api), [RPC & Cluster entities](/effect/system), [Effect UI](/effect-ui), [email routing](/email), and [ontologies](/ontology).

## 2. Inference without boilerplate; authority in the signature {#types-and-effects}

Underneath custom forms sits one unified **Hindley–Milner + operational Effect** type checker with refined types, structural records, open polymorphic variants, and GADTs. Ordinary logic is typed without annotations—hover `task-status` below, or replace `1` with `"one"` on the last line:

```forma
(type WorkerId (String :pattern "^w-[0-9]+$" :min-length 3))

(define reminder-limit 3)
(define reminders-left [sent] (- reminder-limit sent))

(define task-status [worker sent]
  {:worker worker
   :remaining (reminders-left sent)
   :can-remind (> (reminders-left sent) 0)})

(define sample-status (task-status "w-1042" 1))
```

Pure code computes values; operational steps touch outside systems. In Forma, **there is no ambient authority**: a function's type names what it returns, every typed error it can raise, and every capability it may invoke.

<<< @/snippets/home/payroll.lisp{lisp inspect=payroll.lisp}

`(Effect WorkerId [NotCleared PayrollUnavailable] [Payroll.enroll])` reads left to right: returns `WorkerId`, fails in at most two named ways, and touches one capability, `Payroll.enroll`. Open the inspector beneath the block to see every form's inferred type and effect, or delete `Payroll.enroll` from the signature to watch the checker reject the body.

From those checked declarations, Forma compiles directly to idiomatic **Effect 4 TypeScript**—with Schema validators, `TaggedError` classes, `Context.Service` tags, and `Effect.gen`—and offers an experimental **[Blood](/targets)** target for a first-order native subset:

::: code-group
<<< @/snippets/home/payroll.ts{ts} [Effect 4 TypeScript]

```text [Forma REPL]
$ forma build payroll.lisp --target effect-ts
$ forma repl --target effect-ts
forma> :infer release-to-payroll
(-> WorkerId Bool (Effect WorkerId [NotCleared PayrollUnavailable] [Payroll.enroll]))
```
:::

## 3. Built for agents to write—and humans to interrogate {#agents-and-verification}

Agents can write more code than a team can review line by line. Forma gives both agents and reviewers structured ground truth instead of guesswork.

Press **Introduce error** below to simulate an agent removing a permission it assumed was unused:

<WorkbenchEmbed example="payroll" file="payroll.lisp" title="The payroll release in the workbench" />

The checker pins the violation to the offending call, reports typed `?hole` goals and candidates, and attaches structured `RepairPlan`s—the exact machine-readable loop exposed over **[MCP](/mcp)** (`forma mcp` locally, or live right now at `https://forma-lang.com/mcp`).

Go beyond syntax and types with Forma's interactive semantic labs, all running directly in your browser:

<div class="lp-labs">
  <a class="lp-lab" href="/playground/read?example=coverage" target="_self">
    <strong>Behavioral Witness Search</strong>
    <span>Mutate a rule while its laws stay green—surface the concrete $75.01 receipt where two valid policies disagree.</span>
  </a>
  <a class="lp-lab" href="/playground/store" target="_self">
    <strong>Content-Addressed Codebase Store</strong>
    <span>Run dual-agent CAS transactions with DefHash indexing, EvidenceCache hits, policy guards, and live Effect TS output.</span>
  </a>
  <a class="lp-lab" href="/playground/revisions" target="_self">
    <strong>Three-Way Semantic Policy Diff</strong>
    <span>Edit two copies of a Markdown policy concurrently: prose edits preserve the semantic hash; rule conflicts trace dependents.</span>
  </a>
  <a class="lp-lab" href="/playground/sandbox/effect" target="_self">
    <strong>Multi-File Package Sandboxes</strong>
    <span>Open full workspaces (forma.json + preludes) for Effect, Effect UI, Ontology, Email, and Workflows with shareable snapshots.</span>
  </a>
</div>

## 4. This webpage is a Forma program {#literate-markdown}

The same engine runs in this browser tab, on the command line, in an editor, and inside an agent's MCP tools:

```sh
npm install @forma-language/forma effect
npx forma check docs/index.md
claude mcp add --transport http forma https://forma-lang.com/mcp
```

- **Literate authoring:** `forma check`, `forma test`, and `forma fmt` read `.md` and `.forma.md` directly and remap every diagnostic to its exact Markdown line, so prose and executable rules are reviewed as one change. See [Literate Markdown](/literate-markdown).
- **Editor & agent surfaces:** `forma lsp` serves multi-file hover, completions, and repair code actions; `forma mcp --semantic` adds `semantic_compare`, `semantic_distinguish`, and read-only review proposals.
- **Embedded host runtime:** `@forma-language/forma` embeds in Node or browser workers with `CapabilityManifest` pre-flight inspection, cooperative resource budgets, and `forma-journal/v1` deterministic host-call replay ([Embedding](/embedding)).

Here is the raw Markdown behind section 1 of this page:

<<< @/index.md#read{md}

The name is the [Latin word](https://logeion.uchicago.edu/forma) for form, shape, or figure. In [his 1960 paper on Lisp](https://www-formal.stanford.edu/jmc/recursive.pdf), John McCarthy showed that the machinery that computes can itself be written down and examined. Forma asks the same of the machinery that checks.

## 5. What you can rely on today {#today}

Forma checks structure, types, references, and effects; it cannot tell you whether a rule is fair or legally sufficient, and a person still owns that call.

- **Pre-alpha research (`0.x`).** Packages evolve without compatibility promises yet; APIs, syntax, and wire formats can change ([Publishing](/publishing)).
- **Shipped core & Effect target.** One unified TypeScript engine powers the CLI, LSP, MCP server, browser playground, `form` preludes, content-addressed `forma store`, and Effect 4 TypeScript + Schema codegen.
- **Experimental & bounded surfaces.** The [Blood](/targets) target covers a first-order subset and requires an external Blood compiler. Browser witness search explores bounded domains; Lean and Z3 proof backends ([Embedding](/embedding#verification-backends)) require local binaries and treat failed proof attempts as inconclusive. Whether Forma's structural MCP loop measurably improves agent accuracy over TypeScript is a planned [roadmap benchmark](/roadmap), not a claimed result.
- **Not a fit yet** for general-purpose application programming where plain TypeScript is enough, numeric/throughput-critical compute, or teams that need frozen `1.0` APIs today.

## Notes for engineers {#for-engineers}

::: details You already have TypeScript. Why a second language?

A disciplined TypeScript builder that emits the same data gets you much of this, with tooling your team already knows. Forma is a second compiler to pin and maintain, so it has to earn its place.

| | A TypeScript builder | Forma |
| --- | --- | --- |
| **What reaches the runtime** | Plain data | Plain data. No difference: the data is the contract either way |
| **A domain error** | A type error at the builder call, or a validator failure after the data is built | The form's own check, reported at the slot in the author's source, with a `RepairPlan` |
| **A construct that binds names** | A helper function; scope and references are checked by convention or at runtime | The form declares what it binds and what is in scope, and the checker enforces it |
| **Reviewing a change** | Source diff, plus whatever the build expands to | Source diff, semantic `DefHash`, and bounded witness search over concrete inputs |
| **Tooling and familiarity** | Mature editors, refactoring, and a language everyone reads | Pre-alpha, a language server, and parentheses your reviewers have to learn |
| **Agent edits** | Broad model exposure and many examples | Structural forms, typed `?holes`, and repairs over MCP. Whether that yields fewer semantic mistakes is an open benchmark |

What would settle it:

- **Same data, or it does not count.** Equivalent sources in both languages should produce identical validated output, compared by digest.
- **Review by someone unfamiliar.** Give reviewers the same edits in both languages: change a condition, bump a shared library, introduce a wrong reference. Count who finds the affected behavior.
- **Agents under the same budget.** Run the same edits through both languages and through raw data as a control. Count semantic successes, repair rounds, and unintended changes.
- **A bounded win is still a win.** If Forma only pays for a shared library of forms, keep it there and consume its compiled data from TypeScript.

:::

::: details How does Forma compare with other typed Lisps and configuration languages?

| | Who writes the typing rules | Checking | Output | Trade-off |
| --- | --- | --- | --- | --- |
| **Typed Clojure, Typed Racket, Coalton** | The type system's authors | Static types for Clojure, Racket, or Common Lisp code | Programs on the host runtime | A domain language gets the host's rules, not its own |
| **Turnstile** | Language authors, as Racket macros | Whatever the rules say; the rules are trusted | Racket programs | Racket only |
| **Racket `#lang`** | Language authors | Whatever you build | Programs on the Racket runtime | Hard to embed in a TypeScript or browser stack |
| **Schemas** (Malli, JSON Schema) | Schema authors | Data, at runtime | Validators | Checks values, not the programs that build them |
| **Config languages** (CUE, Pkl, Dhall, Nickel) | The language's authors | Strong, for data | JSON, YAML, and other data | No new forms, no effect or capability tracking |
| **Forma** | Prelude authors, as typed forms | Unified HM inference, form checks, operational effect sets | Typed IR (`application/vnd.forma.ir+json`), Effect 4 TypeScript, experimental Blood | Pre-alpha, target coverage varies |

:::
