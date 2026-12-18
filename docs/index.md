---
title: Forma
titleTemplate: false
description: Forma is an experimental typed Lisp for configuration you have to get right. This page explains it with Forma's own tools, from plain code to the compiler workbench, using staffing onboarding as the example.
sidebar: false
aside: false
pageClass: forma-plain
---

<script setup>
import experiment from "./snippets/home/library-experiment.json";
</script>

# Onboarding rules are programs. Check them before they run.

Forma is a pre-alpha typed Lisp for configuration you have to get right. The vocabulary of a domain is a library you write, and the checker rejects a bad rule at the line its author wrote, whether the author was you or your agent.

This page is one plain Markdown file. It explains Forma with Forma's own tools, and each section uses a heavier one than the last:

1. [Read it](#read-it): code on a page.
2. [See the source](#see-the-source): the Markdown this page is written in.
3. [Hover it](#hover-it): the reader, with types and live checking.
4. [Inspect it](#inspect-it): the reader's inspector.
5. [Change the language](#change-the-language): the two-file playground.
6. [Watch the checker](#watch-the-checker): the workbench, with an outline of every type and effect.
7. [Take it home](#take-it-home): the CLI, the language server, and MCP.

Stop at whichever level answers your question. Staffing is the example throughout; nothing in the compiler knows about it.

<!-- #region read -->
## 1. Read it {#read-it}

A staffing account is configuration: which forms a placement owes, and who completes each one. Written in Forma, two of those requirements look like this.

<<< @/snippets/home/account.lisp{lisp fragment}

That is all a reviewer has to read. Each line names a requirement, the form it needs, and who owes it. There is no tool in this section: the block above is highlighted text.
<!-- #endregion read -->

## 2. See the source {#see-the-source}

Here is the Markdown for the section you just read, imported from this page's own file.

<<< @/index.md#read{md}

A Forma document is Markdown with `forma` fences. Prose explains the rules, and the fences are the rules. `forma check` reads the file directly and reports errors at the Markdown line and column, so a policy and its explanation are reviewed as one diff. [Literate Markdown](/literate-markdown) covers the details.

## 3. Hover it {#hover-it}

The same kind of block, now with the reader attached. This one sets how many times an open onboarding task may nudge a worker, then describes a worker's task.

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

Hover `task-status` to see a type nobody wrote. Then edit the last line to pass `"one"` instead of `1`: the checker underlines it as you type. The block was checked once already, when this site was built.

## 4. Inspect it {#inspect-it}

Some rules deserve a closer look. Releasing a worker to payroll is the step you least want an agent to improvise, so its type says what it returns, how it can fail, and what it may touch.

<<< @/snippets/home/payroll.lisp{lisp inspect=payroll.lisp}

`(Effect WorkerId [NotCleared PayrollUnavailable] [Payroll.enroll])` reads as: returns a `WorkerId`, can fail in exactly two ways, and uses one capability. Open the details under the code for the inspector, or delete `Payroll.enroll` from the signature and read the diagnostic.

## 5. Change the language {#change-the-language}

`requirement` in section 1 is not a compiler keyword. A library defines it: its slots, the form keys it accepts, a domain check, and the repair that check offers. That takes two files, so it takes a bigger tool.

<WorkbenchEmbed :src="experiment.embedHref" :href="experiment.href" title="A compliance library and an account in the playground" />

Two things to try:

- In `prelude.lisp`, change every `irs.w-4-2026` to `irs.w-4-2027`. The W-4 changes every year. The account in `example.lisp` now fails at its own line, without one character of the account changing.
- In `example.lisp`, set an assignee to `""`. The error is the library's own `onboarding/empty-assignee`, and it carries a repair a tool can apply.

The **Result** tab is plain data. No Forma closure reaches your runtime: your engine interprets those records. Forma has checked the account. It has not assigned a task or contacted a worker.

## 6. Watch the checker {#watch-the-checker}

The payroll program from section 4 again, in the workbench. This is the tool for the person who maintains the rules: a structural editor, an outline of every form with its type and effect, and a scripted mistake. Press **Introduce error** to drop the payroll capability and watch where the checker points.

<WorkbenchEmbed example="payroll" file="payroll.lisp" title="The payroll release in the workbench" />

## 7. Take it home {#take-it-home}

Everything above ran in your browser on one TypeScript engine. The same engine is a CLI, a language server, and an MCP server for agents.

```sh
npm install @forma-language/forma effect
npx forma check account.forma.md
npx forma mcp
```

`forma check` returns located diagnostics. A typed hole such as `?assignee` reports the type it expects. `forma mcp` serves check, run, format, and node-addressed edits to an agent. Start with [Authoring](/authoring), [the MCP server](/mcp), or [writing your first form](/writing-a-form).

## Why a language for this

A person takes a job with an employer, for a client, in a jurisdiction. Those facts create requirements: a tax form, a work-eligibility check, this client's site-safety acknowledgement. Each one has conditions, someone who owes it, and evidence that satisfies it.

In most systems the meaning of one requirement is spread across schemas, screens, policy logic, automations, and integrations. Each layer holds a partial reading of the rule. A regulatory change touches several of them, and a customer variation adds another branch. Agents can write that code faster, which mostly gives you more of it.

The alternative is to declare the domain once and treat the declaration as software: validated, versioned, tested against representative workers, and reviewed before it is published. Forma is one way to write that declaration. It checks structure, types, references, and effects. It does not check that a rule is legally sufficient. A person still owns that.

If your job is to direct agents and answer for what ships, the scarce thing is a check you trust. Forma gives you four today:

- **The vocabulary is yours.** `requirement` is a form in a library, and so would `policy` or `requires` be. Each declares its slots, the names it binds, and the data it produces.
- **The checks travel with the form.** A form carries its own `:check`, the inputs it must reject in `:rejects`, and the `:repair` it offers.
- **An agent can close the loop.** Diagnostics have source spans, typed holes report expected types, and the language services are available over MCP.
- **It lands in your stack.** An account elaborates to plain JSON typed by your IR. Effectful operations compile to Effect 4 TypeScript and Schema.

## You already have TypeScript

A disciplined TypeScript builder that emits the same data gets you much of this, with tooling your team already knows. Forma is a second compiler to pin and maintain, so it has to earn its place. Here is where the two differ and where they do not.

| | A TypeScript builder | Forma |
| --- | --- | --- |
| **What reaches the runtime** | Plain data | Plain data. No difference: the data is the contract either way |
| **A domain error** | A type error at the builder call, or a validator failure after the data is built | The form's own check, reported at the slot in the author's source, with a repair |
| **A construct that binds names** | A helper function; scope and references are checked by convention or at runtime | The form declares what it binds and what is in scope, and the checker enforces it |
| **Reviewing a change** | Source diff, plus whatever the build expands to | Source diff, plus whatever the forms expand to. A one-line library bump can change many records in both |
| **Tooling and familiarity** | Mature editors, refactoring, and a language everyone reads | Pre-alpha, a language server, and parentheses your reviewers have to learn |
| **Agent edits** | Broad model exposure and many examples | Structural forms, typed holes, and repairs. Whether that means fewer semantic mistakes has not been measured |

What would settle it:

- **Same data, or it does not count.** Equivalent sources in both languages should produce identical validated output, compared by digest. Formatting success and fewer tokens are not the result that matters.
- **Review by someone unfamiliar.** Give reviewers the same edits in both languages: change a condition, bump a shared library, introduce a wrong reference. Count who finds the affected behavior.
- **Agents under the same budget.** Run the same edits through both languages and through raw data as a control. Count semantic successes, repair rounds, and unintended changes.
- **A bounded win is still a win.** If Forma only pays for a shared library of forms, keep it there and consume its compiled data from TypeScript.

A staffing-domain consumer outside this repository compiles one example account from Forma and from its TypeScript DSL, and its tests require the two packages to match resource for resource. That is a parity test on an example account, not a production deployment.

## Where Forma fits

Staffing is only the example. Underneath it, Forma asks a narrower question: how much of a language can be described inside a library? A library called a **prelude** can introduce a new form, say which names it binds, constrain its arguments, and describe the data it produces. The compiler supplies the machinery that enforces those declarations.

| | Who writes the typing rules | Checking | Output | Trade-off |
| --- | --- | --- | --- | --- |
| **Typed Clojure, Typed Racket, Coalton** | The type system's authors | Static types for Clojure, Racket, or Common Lisp code | Programs on the host runtime | A domain language gets the host's rules, not its own |
| **Turnstile** | Language authors, as Racket macros | Whatever the rules say; the rules are trusted | Racket programs | Racket only |
| **Racket `#lang`** | Language authors | Whatever you build | Programs on the Racket runtime | Hard to embed in a TypeScript or browser stack |
| **Schemas** (Malli, JSON Schema) | Schema authors | Data, at runtime | Validators | Checks values, not the programs that build them |
| **Config languages** (CUE, Pkl, Dhall, Nickel) | The language's authors | Strong, for data | JSON, YAML, and other data | No new forms, no effect or capability tracking |
| **Forma** | Prelude authors, as typed forms | Hindley–Milner inference, form checks, effect sets | Typed IR (`application/vnd.forma.ir+json`), Effect TypeScript | Pre-alpha, one Lisp surface and one generated target so far |

The compliance library on this page is a toy. Larger vocabularies written the same way are in the [prelude catalog](/preludes/), each with a reference page generated from its source: [email rules](/preludes/email), [HTTP APIs](/preludes/http-api), [Effect UI](/preludes/elm), [ontology](/preludes/ontology), and [the kernel](/preludes/kernel). [WorldVM's world language is a Forma prelude.](https://worldvm.com)

## What you can rely on today

- **It is pre-alpha research.** Packages are 0.x and change without notice. There are no stable APIs, wire formats, or host ABI yet.
- **Releases lag `main`.** npm has the last released version. [Publishing](/publishing) records the distribution contract and release gates.
- **One generated target.** Effect TypeScript and Effect Schema are generated today. Other emitters and hosts are proposals in [RFC 0021](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0021-languages-as-libraries.md), not built.
- **One Lisp surface.** Forma's own syntax is the only surface; Clojure spellings are macros over it.
- **Not a fit yet** for general application programming, numeric or throughput-critical code, or teams that need stable APIs today.

The name is the [Latin word](https://logeion.uchicago.edu/forma) for form, shape, or figure. In [his 1960 paper on Lisp](https://www-formal.stanford.edu/jmc/recursive.pdf), John McCarthy showed that the apparatus that computes can itself be written down and examined. Forma asks the same of the apparatus that checks.
