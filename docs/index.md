---
title: Forma
titleTemplate: false
description: Forma is a language for rules that people can read and machines can check. This page follows one onboarding rule from the day it is written to the day the law changes, with every code block checked and live.
sidebar: false
aside: false
pageClass: forma-plain
---

<script setup>
import experiment from "./snippets/home/library-experiment.json";
</script>

# The rules we live by should be readable by anyone and checkable by a machine

Ana starts a new job on Monday. Before her first paycheck, a dozen things have to happen. She signs a tax form. Someone confirms she is allowed to work. She acknowledges the client's safety rules. Each of those steps exists because a rule somewhere says it must.

Ask where those rules live and the honest answer is: everywhere. A spreadsheet, a database table, three screens, an automation nobody wants to touch, and the memory of whoever set it up. Nobody can read the whole rule in one place, so nobody can say for sure that it is right.

Forma is a language for writing those rules down once, in a form a person can read and a machine can check. This page follows one rule through its life: the day it is written, the day someone questions it, the day the law changes, and the night an agent makes a mistake. Read it straight through like a story. Every code block is real, and each chapter lets you do a little more with it, until by the end you are changing the language itself.

<!-- #region read -->
## Chapter 1. Someone writes the rule down {#read-it}

Priya runs onboarding for a staffing company. A client asks that every worker placed with it complete two forms, so she writes that down.

<<< @/snippets/home/account.lisp{lisp fragment}

You do not need to know any programming to read this. Each line names a requirement, the form it needs, and who owes it. The parentheses are the only unusual thing on the page, and you have just read past them.
<!-- #endregion read -->

## Chapter 2. The rule and its explanation are one document {#see-the-source}

Rules usually live far from the words that explain them. A policy document says one thing, the system does another, and the gap shows up during an audit. In Forma, the explanation and the rule sit in the same file.

This page is an example. Here is the Markdown behind the chapter you just read, pulled from this page's own source.

<<< @/index.md#read{md}

The prose explains the rule, and the code block is the rule. The `forma check` command reads a file like this directly and reports a mistake at its line in the document, so a policy and its explanation are reviewed together, as one change. [Literate Markdown](/literate-markdown) covers the details.

## Chapter 3. The page talks back {#hover-it}

Ana's onboarding tasks send her reminders, and Priya does not want her nagged forever: three reminders, then a person steps in. Here is that rule, and this time the page is listening.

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

Hover over `task-status`. Forma has worked out what it takes and what it returns, although nobody wrote that down. Now change the `1` on the last line to `"one"`. The page underlines your mistake as you type, the way a spell checker underlines a typo, except that it understands numbers, names, and what each rule expects. This block was checked once already, when the site was built, and it is being checked again in your browser now.

## Chapter 4. The step nobody should improvise {#inspect-it}

Some steps matter more than others. Once Ana's paperwork is complete, she is released to payroll. Get that wrong and someone is paid who should not be, or someone is not paid at all. This is the step you least want a person or a program to improvise, so its rule says exactly what it is allowed to do.

<<< @/snippets/home/payroll.lisp{lisp inspect=payroll.lisp}

Read the line that begins `(Effect WorkerId ...` as a promise in three parts. It returns a worker ID. It can fail in exactly two named ways: the worker is not cleared, or payroll is unavailable. And it may touch exactly one outside system, `Payroll.enroll`. Anything else is a mistake the checker catches before the rule runs.

Open the details under the code to see the inspector. Or delete `Payroll.enroll` from the promise and watch the checker object, because the rule now does something it said it would not.

## Chapter 5. The law changes {#change-the-language}

Every January the tax form changes. In most systems that means a hunt: which screens mention the old form, which automations, which customer setups? Someone always misses one.

The word `requirement` that Priya used in chapter 1 is not built into Forma. It comes from a small library written in Forma, one that describes this business: which forms exist, what a requirement needs, and what counts as a mistake. Forma calls a library like this a **prelude**, because it comes before the rules that use it. The library and Priya's account are two files, so here they are side by side.

<WorkbenchEmbed :src="experiment.embedHref" :href="experiment.href" title="A compliance library and an account in the playground" />

Try the January problem yourself:

- In `prelude.lisp`, change every `irs.w-4-2026` to `irs.w-4-2027`. The library now knows about the new form. Switch to `example.lisp`: Priya's account fails at its own line, pointing at the old form, although nobody touched the account.
- In `example.lisp`, set an assignee to `""`. The error is the library's own, `onboarding/empty-assignee`, written in the business's words, and it comes with a fix a tool can apply.

Nothing on this page has assigned a task or contacted a worker. The **Result** tab shows plain data, the checked account, which the company's own systems then carry out. Forma's job is to make sure that data is right before anyone acts on it.

## Chapter 6. The night an agent makes a mistake {#watch-the-checker}

More and more of this work is done by AI agents. They are fast, and they are confidently wrong just often enough to be dangerous. Suppose that one night an agent tidying the payroll code decides a permission looks unused and removes it.

Here is the payroll rule from chapter 4 in the workbench, the tool for the person who maintains the rules. It shows every part of the program with what it returns and what it touches. Press **Introduce error** to play the agent's part.

<WorkbenchEmbed example="payroll" file="payroll.lisp" title="The payroll release in the workbench" />

The checker points at the exact line, says what is missing, and refuses the change. The agent reads the same message you do, fixes its own mistake, and tries again. Nobody is woken up, and no worker is paid wrongly. When people direct agents and answer for what ships, this is the scarce thing: a check they can trust.

## Chapter 7. The rule goes to work {#take-it-home}

Everything above ran in your browser. The same engine runs on a laptop, in an editor, and inside an agent's toolbox.

```sh
npm install @forma-language/forma effect
npx forma check account.forma.md
npx forma mcp
```

`forma check` reports each mistake at its line. `forma lsp` gives an editor the hovering and underlining you saw in chapter 3. `forma mcp` gives an agent the same checks, plus careful, structured edits. When the rules are right, Forma hands them to the company's software as plain data and as typed [Effect](/effect) TypeScript, so the code that carries out a rule is held to the same promises the rule made.

Start with [Authoring](/authoring), [writing your first form](/writing-a-form), or [the MCP server](/mcp).

## Epilogue. Every domain has a Priya {#beyond-onboarding}

This page used staffing, but nothing in Forma knows about staffing. The compiler knows nothing about W-4s, assignees, or payroll. All of that came from a twenty-five-line library, and anyone can write one for their own world.

So the story repeats wherever rules matter and their authors are not programmers. A marketing team decides who receives which email. An engineering team agrees on the shape of an API. A game designer sets the laws of a fictional world. Each of them has rules that are spread across too many places and checked by too few things. [The prelude catalog](/preludes/) has libraries for [email rules](/preludes/email), [HTTP APIs](/preludes/http-api), [interfaces](/preludes/elm), [ontologies](/preludes/ontology), and [the kernel](/preludes/kernel). [WorldVM's language for game worlds is a Forma prelude](https://worldvm.com).

The ambition is simple to say and hard to do. The rules an organization runs on should be written once, read by anyone it affects, checked by a machine before they act, and safe to change when the world changes. Forma checks structure, types, references, and effects. It cannot tell you whether a rule is fair or legally sufficient. A person still owns that, and now they can see the whole rule while they decide.

The name is the [Latin word](https://logeion.uchicago.edu/forma) for form, shape, or figure. In [his 1960 paper on Lisp](https://www-formal.stanford.edu/jmc/recursive.pdf), John McCarthy showed that the machinery that computes can itself be written down and examined. Forma asks the same of the machinery that checks.

## Where the story stands today {#today}

- **It is pre-alpha research.** Packages are 0.x and change without notice. There are no stable APIs, wire formats, or host interfaces yet. [Publishing](/publishing) records what each release promises.
- **One language, one target.** Forma has one Lisp surface, and it generates Effect TypeScript and Effect Schema. Other targets are [proposals](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0021-languages-as-libraries.md), not built.
- **Not a fit yet** for general application programming, numeric or throughput-critical code, or teams that need stable APIs today.

## Notes for engineers {#for-engineers}

The story leaves out the comparisons an engineer will ask about first. They are here.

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

Underneath the story, Forma asks a narrow question: how much of a language can be described inside a library? A prelude can introduce a new form, say which names it binds, constrain its arguments, and describe the data it produces. The compiler supplies the machinery that enforces those declarations.

| | Who writes the typing rules | Checking | Output | Trade-off |
| --- | --- | --- | --- | --- |
| **Typed Clojure, Typed Racket, Coalton** | The type system's authors | Static types for Clojure, Racket, or Common Lisp code | Programs on the host runtime | A domain language gets the host's rules, not its own |
| **Turnstile** | Language authors, as Racket macros | Whatever the rules say; the rules are trusted | Racket programs | Racket only |
| **Racket `#lang`** | Language authors | Whatever you build | Programs on the Racket runtime | Hard to embed in a TypeScript or browser stack |
| **Schemas** (Malli, JSON Schema) | Schema authors | Data, at runtime | Validators | Checks values, not the programs that build them |
| **Config languages** (CUE, Pkl, Dhall, Nickel) | The language's authors | Strong, for data | JSON, YAML, and other data | No new forms, no effect or capability tracking |
| **Forma** | Prelude authors, as typed forms | Hindley–Milner inference, form checks, effect sets | Typed IR (`application/vnd.forma.ir+json`), Effect TypeScript | Pre-alpha, one Lisp surface and one generated target so far |

:::

::: details What does the checker actually guarantee?

- **The vocabulary is yours.** `requirement` is a form in a library, and so would `policy` or `requires` be. Each declares its slots, the names it binds, and the data it produces.
- **The checks travel with the form.** A form carries its own `:check`, the inputs it must reject in `:rejects`, and the `:repair` it offers.
- **An agent can close the loop.** Diagnostics have source spans, typed holes such as `?assignee` report the type they expect, and the language services are available over MCP.
- **It lands in your stack.** An account elaborates to plain JSON typed by your IR. Effectful operations compile to Effect 4 TypeScript and Schema.

:::
