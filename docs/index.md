---
title: Forma
titleTemplate: false
description: Forma is a typed Lisp where a library defines new forms, with their types, the mistakes they reject, and the fixes they offer. Programs in that vocabulary are checked at the line their author wrote and compiled to plain data and Effect TypeScript.
sidebar: false
aside: false
pageClass: forma-plain
---

<script setup>
import experiment from "./snippets/home/library-experiment.json";
</script>

# Write the language your domain speaks. Forma checks it.

Forma is a typed Lisp in which a library defines new forms, together with their types, the mistakes they reject, and the fixes they offer. Programs written in that vocabulary are checked at the line their author wrote, whether the author is a person or an agent. They then compile to plain data and typed Effect TypeScript.

Most languages fix their checking rules. You can add functions and types to TypeScript, but you cannot teach its checker what a valid onboarding requirement is. Configuration languages check data, but you cannot add a new form to them. In Forma, the domain's vocabulary and its rules ship together as a library, and the compiler enforces both.

This page shows that with one small example: Priya, who runs onboarding at a staffing company, writes down the forms a new hire like Ana owes before her first paycheck. Each section opens up a little more of the machinery, and every code block on the page is real and checked.

<!-- #region read -->
## 1. A program in a domain language {#read-it}

Here is Priya's account. It says which forms every placement at one client owes, and who completes each one.

<<< @/snippets/home/account.lisp{lisp fragment}

You can read it without knowing Forma. Each line names a requirement, the form it needs, and who owes it. `requirement` is not a Forma keyword.
<!-- #endregion read -->

## 2. The library that defines it {#the-library}

`requirement` comes from a 25-line library, which Forma calls a **prelude** because it comes before the programs that use it. Here is all of it.

<<< @/snippets/home/library.lisp{lisp fragment}

The `form` declaration is the whole language. It gives the form's shape, the type of each slot, the name it declares, and the data it produces (`:ir`). Its `:check` rejects an empty assignee with an error in the domain's own words, `onboarding/empty-assignee`, plus a repair a tool can apply. `:examples` and `:rejects` are the library's own tests: `forma prelude check` confirms the example passes, the rejected program fails with exactly that error, and the repair turns it into the `:becomes` program.

## 3. Change the library, and its programs are rechecked {#change-the-language}

Here are the library and the account side by side in the playground.

<WorkbenchEmbed :src="experiment.embedHref" :href="experiment.href" title="A compliance library and an account in the playground" />

Try two edits:

- **Change the language.** In `prelude.lisp`, change every `irs.w-4-2026` to `irs.w-4-2027`, as the tax form changes every year. Switch to `example.lisp`. The account now fails at its own line, although no character of it changed.
- **Break a program.** In `example.lisp`, set an assignee to `""`. The library's own error appears at that slot, with its repair.

The **Result** tab shows what reaches your runtime: plain records typed by the library's IR, `RequirementIR`. No Forma code runs in production. Your engine reads those records and acts on them.

## 4. Every program is typed, without annotations {#hover-it}

The checker underneath the forms is Hindley–Milner inference, so ordinary code is typed too. This block decides when a worker may get another reminder about an open task.

```forma
(type WorkerId (String :pattern "^w-[0-9]+$" :min-length 3))

(define reminder-limit 3)

(define reminders-left [sent]
  (- reminder-limit sent))

(define task-status [worker sent]
  {:worker worker
   :remaining (reminders-left sent)
   :can-remind (> (reminders-left sent) 0)})

(define sample-status (task-status "w-1042" 1))
```

Hover over `task-status` to see the type Forma worked out. Then change the `1` on the last line to `"one"`, and the block marks the mistake as you type. The site's build checked this block, and your browser checks it again now.

## 5. Types also say what a step may do {#inspect-it}

Releasing a cleared worker to payroll is a step you never want improvised. Its type lists how the step can fail and which outside systems it may touch.

<<< @/snippets/home/payroll.lisp{lisp inspect=payroll.lisp}

`(Effect WorkerId [NotCleared PayrollUnavailable] [Payroll.enroll])` reads: it returns a `WorkerId`, it fails in exactly two named ways, and it uses one capability, `Payroll.enroll`. Open the inspector under the code to see each form's type and effect. Or delete `Payroll.enroll` from the signature, and the checker rejects the call that needs it.

## 6. An agent gets the same answer you do {#watch-the-checker}

Agents write a growing share of code like this, and they are confidently wrong just often enough to matter. Here is the payroll program in the workbench, which outlines every form with its type and effect. Press **Introduce error** to play an agent that removes a permission it thinks is unused.

<WorkbenchEmbed example="payroll" file="payroll.lisp" title="The payroll release in the workbench" />

The checker points at the line, names what is missing, and refuses the program. An agent receives the same located diagnostic over MCP, with typed holes that report the type they expect and repairs it can apply, so it can fix its own mistake. Whether that makes agents measurably more accurate than they are in TypeScript has not been tested yet; the notes at the end say how it could be.

## 7. What you get {#take-it-home}

The same engine runs in this page, on the command line, in an editor, and in an agent's tools.

```sh
npm install @forma-language/forma effect
npx forma check account.forma.md
npx forma mcp
```

`forma check` reports each mistake at its line. `forma lsp` gives an editor the hover and live checking you used above. `forma mcp` gives an agent the checks plus structural edits. Programs elaborate to JSON typed by the library's IR, and effectful code compiles to [Effect](/effect) 4 TypeScript and Schema.

This page is itself a Forma document. Here is the Markdown behind section 1:

<<< @/index.md#read{md}

`forma check` reads a file like this directly and reports errors at their Markdown line, so a rule and its explanation are reviewed as one change. See [Literate Markdown](/literate-markdown). To go further, start with [writing your first form](/writing-a-form), [Authoring](/authoring), or [the MCP server](/mcp).

## Other domains, same mechanism {#beyond-onboarding}

Nothing in the compiler knows about staffing. The [prelude catalog](/preludes/) has larger vocabularies built the same way: [email rules](/preludes/email), [HTTP APIs](/preludes/http-api), [Effect UI](/preludes/elm), [ontologies](/preludes/ontology), and [the kernel](/preludes/kernel). [WorldVM's language for game worlds is a Forma prelude](https://worldvm.com).

Forma checks structure, types, references, and effects. It cannot tell you whether a rule is fair or legally sufficient, and a person still owns that call.

The name is the [Latin word](https://logeion.uchicago.edu/forma) for form, shape, or figure. In [his 1960 paper on Lisp](https://www-formal.stanford.edu/jmc/recursive.pdf), John McCarthy showed that the machinery that computes can itself be written down and examined. Forma asks the same of the machinery that checks.

## What you can rely on today {#today}

- **It is pre-alpha research.** Packages are 0.x and change without notice. There are no stable APIs, wire formats, or host interfaces yet. [Publishing](/publishing) records what each release promises.
- **One language, one target.** Forma has one Lisp surface, and it generates Effect TypeScript and Effect Schema. Other targets are [proposals](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0021-languages-as-libraries.md), not built.
- **Not a fit yet** for general application programming, numeric or throughput-critical code, or teams that need stable APIs today.

## Notes for engineers {#for-engineers}

::: details You already have TypeScript. Why a second language?

A disciplined TypeScript builder that emits the same data gets you much of this, with tooling your team already knows. Forma is a second compiler to pin and maintain, so it has to earn its place.

| | A TypeScript builder | Forma |
| --- | --- | --- |
| **What reaches the runtime** | Plain data | Plain data. No difference: the data is the contract either way |
| **A domain error** | A type error at the builder call, or a validator failure after the data is built | The form's own check, reported at the slot in the author's source, with a repair |
| **A construct that binds names** | A helper function; scope and references are checked by convention or at runtime | The form declares what it binds and what is in scope, and the checker enforces it |
| **Reviewing a change** | Source diff, plus whatever the build expands to | Source diff, plus whatever the forms expand to. A one-line library bump can change many records in both |
| **Tooling and familiarity** | Mature editors, refactoring, and a language everyone reads | Pre-alpha, a language server, and parentheses your reviewers have to learn |
| **Agent edits** | Broad model exposure and many examples | Structural forms, typed holes, and repairs. Whether that means fewer semantic mistakes has not been measured |

What would settle it:

- **Same data, or it does not count.** Equivalent sources in both languages should produce identical validated output, compared by digest.
- **Review by someone unfamiliar.** Give reviewers the same edits in both languages: change a condition, bump a shared library, introduce a wrong reference. Count who finds the affected behavior.
- **Agents under the same budget.** Run the same edits through both languages and through raw data as a control. Count semantic successes, repair rounds, and unintended changes.
- **A bounded win is still a win.** If Forma only pays for a shared library of forms, keep it there and consume its compiled data from TypeScript.

A staffing-domain consumer outside this repository compiles one example account from Forma and from its TypeScript DSL, and its tests require the two to match resource for resource. That is a parity test on an example account, not a production deployment.

:::

::: details How does Forma compare with other typed Lisps and configuration languages?

| | Who writes the typing rules | Checking | Output | Trade-off |
| --- | --- | --- | --- | --- |
| **Typed Clojure, Typed Racket, Coalton** | The type system's authors | Static types for Clojure, Racket, or Common Lisp code | Programs on the host runtime | A domain language gets the host's rules, not its own |
| **Turnstile** | Language authors, as Racket macros | Whatever the rules say; the rules are trusted | Racket programs | Racket only |
| **Racket `#lang`** | Language authors | Whatever you build | Programs on the Racket runtime | Hard to embed in a TypeScript or browser stack |
| **Schemas** (Malli, JSON Schema) | Schema authors | Data, at runtime | Validators | Checks values, not the programs that build them |
| **Config languages** (CUE, Pkl, Dhall, Nickel) | The language's authors | Strong, for data | JSON, YAML, and other data | No new forms, no effect or capability tracking |
| **Forma** | Prelude authors, as typed forms | Hindley–Milner inference, form checks, effect sets | Typed IR (`application/vnd.forma.ir+json`), Effect TypeScript | Pre-alpha, one Lisp surface and one generated target so far |

:::
