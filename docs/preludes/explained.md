---
title: What is a prelude?
description: Preludes from first principles. Build a small domain language in one file, see what the checker does with it, and compare the approach with macros, schemas, builders, and configuration languages.
---

# What is a prelude?

A **prelude** is a Forma source file that adds words to the language. Each word has a shape, typed slots, and a rule for the data it produces. Programs written with those words are checked like any other code.

This page builds one from nothing, then looks at why that matters and how it compares with the ways other languages solve the same problem.

## Start with the problem

Suppose your product sends reminders about unfinished paperwork. Each customer wants different timing, so the rules have to live somewhere outside your code. The usual first answer is data:

```json
{
  "reminders": [{ "name": "w4-nudge", "afterDays": 3, "channel": "email" }],
  "escalations": [{ "name": "w4-overdue", "after": "w4-nudg", "to": "recruiter" }]
}
```

That file has a mistake. The escalation points at `w4-nudg`, which does not exist. JSON has no idea, because `"w4-nudg"` is only a string. You find out when the escalation never fires.

You can add a schema, and it will catch a missing field or a wrong type. It still cannot tell that one string is supposed to be the name of another entry. So you write a validator. Then error messages for the validator. Then editor support, documentation, and a way to test all of it. You have now written most of a small language, one piece at a time, and none of the pieces know about each other.

A prelude is what you get when you write that small language on purpose, in one place.

## Every language already has forms

Look at a line of ordinary Forma:

```lisp fragment
(define limit 3)
```

`define` is a **form**. The compiler knows its shape: a name, then a value. It knows the name is new, so later code can refer to `limit`. If you leave out the value, the compiler tells you at that line.

Most languages keep that privilege for themselves. You get the forms the language authors chose, and everything you add is a function or a piece of data.

Forma lets a library add forms with the same standing. That is the whole idea. The rest of this page is what follows from it.

## Build one

Here is the reminder language as a prelude. Read it top to bottom; the notes below go through it.

```lisp file=reminders.lisp
(export reminder escalation)

(type Channel (Union "email" "sms"))
(type ReminderIR
  {:kind "Reminder" :name Symbol :after-days Int :channel Channel})

(form (reminder name {:keys [after-days channel]})
  "Remind a worker about an open task."
  :examples [[(reminder nudge :after-days 3 :channel "email")]]
  :types {:name (Declares Reminder) :after-days (Int :min 1) :channel Channel}
  :ir ReminderIR
  {:kind "Reminder" :name name :after-days after-days :channel channel})

(type EscalationIR {:kind "Escalation" :name Symbol :after Symbol :to String})

(form (escalation name {:keys [after to]})
  "Tell a person when a reminder went unanswered."
  :examples [[(reminder nudge :after-days 3 :channel "email")
              (escalation late :after nudge :to "recruiter")]]
  :types {:name (Declares Escalation) :after (Refers Reminder) :to String}
  :ir EscalationIR
  :check (fn [{:keys [to]}]
    (if (= to "")
      [{:severity :error :code "reminders/nobody-to-tell" :slot :to
        :message "An escalation needs someone to tell."}]
      []))
  {:kind "Escalation" :name name :after after :to to})
```

Each `form` has five parts:

1. **The pattern.** `(reminder name {:keys [after-days channel]})` says a reminder is written as a name followed by two options.
2. **The slot types.** `:types` gives each slot a type. `(Int :min 1)` is an integer of at least one. `Channel` allows `"email"` or `"sms"` and nothing else.
3. **The names.** `(Declares Reminder)` says this slot introduces a new reminder. `(Refers Reminder)` says that slot must name one that exists.
4. **The output.** `:ir` names the type of the data the form produces, and the last expression builds it.
5. **The extra rule.** `:check` is an ordinary function for anything the types cannot say. It returns errors with your own code and your own wording.

Now a customer's rules are a program in that language:

```lisp file=account.lisp
(import "./reminders.lisp" [reminder escalation])

(reminder w4-nudge :after-days 3 :channel "email")
(escalation w4-overdue :after w4-nudge :to "recruiter")
```

`reminder` and `escalation` are not Forma keywords. Forma learned them from the file above. Hover over them in the block to see what the checker knows.

## What the checker does with it

Make the same mistake as the JSON file, and add two more:

```lisp fragment
(reminder w4-nudge :after-days 3 :channel "fax")
(escalation w4-overdue :after w4-nudg :to "recruiter")
```

`forma check account.lisp` reports each one where the author wrote it:

```text
error[elaborate/form-check]: channel does not match any Union member
  --> account.lisp:3:43
   |
 3 | (reminder w4-nudge :after-days 3 :channel "fax")
   |                                           ^^^^^
error[elaborate/unknown-reference]: Unknown reference w4-nudg
  --> account.lisp:4:31
   |
 4 | (escalation w4-overdue :after w4-nudg :to "recruiter")
   |                               ^^^^^^^
```

Nobody wrote those two checks. They follow from the slot types. The rule you did write shows up the same way, under its own code:

```text
error[reminders/nobody-to-tell]: An escalation needs someone to tell.
  --> account.lisp:4:44
   |
 4 | (escalation w4-overdue :after w4-nudge :to "")
   |                                            ^^
```

When the program is correct, what comes out is plain data, typed by `ReminderIR` and `EscalationIR`:

```json
{ "kind": "Reminder", "name": "w4-nudge", "after-days": 3, "channel": "email" }
{ "kind": "Escalation", "name": "w4-overdue", "after": "w4-nudge", "to": "recruiter" }
```

Your application reads those records and acts on them. No Forma runs in production. `forma file declarations account.lisp` prints them, and [Getting started](/authoring#getting-the-ir) shows the full response.

## Why this is powerful

**Mistakes are caught before anything runs, at the line that caused them.** A wrong channel, a negative delay, and a dangling name are all compile errors. The author sees them in the editor while typing.

**Names are real.** In data, a reference is a string that happens to match another string. Here `w4-nudge` is a declared name. The checker resolves it, and tools can treat it as a name instead of guessing from matching text.

**The errors speak your domain's language.** `reminders/nobody-to-tell` is a code you chose, with a message you wrote, attached to the slot you named. A form can also offer a repair that a tool applies; the [homepage](/#the-library) has an example.

**The language is one file.** You can read all of it, review a change to it, and pin a version of it. When the prelude changes, every program that uses it is checked again. Remove `"sms"` from `Channel`, and each account that still uses it fails at its own line, even though nobody edited those accounts.

**The tooling comes with it.** Because the checker knows every form's slots and types, the same definition drives hover and live checking in an editor, `forma describe` for a written reference, the [generated pages in the catalog](/preludes/), and the checks an agent receives over [MCP](/mcp). The `:examples` in the prelude are tested: `forma prelude check` runs each one and reports a form that has none, so the documentation cannot drift from the language.

**The output is boring.** A prelude produces records. Nothing downstream has to know Forma exists, and you can stop using it without rewriting your runtime.

**The compiler stays out of it.** Nothing in Forma knows about reminders, staffing, email, or HTTP. Every domain in the [catalog](/preludes/) is built this way, including the ones that generate [Effect TypeScript](/effect).

## Two ways to load one

The example imports the prelude by path, like any other [file module](/modules). That is the simplest way and works with every command.

A project or a host application can also select a prelude for every program in it, so authors never write the import. That is where the name comes from: it is the part that comes before the program. See [File modules](/modules) for project preludes and packages, and [Embedding](/embedding) for handing a prelude to `createLanguage`.

## How it compares

Plenty of languages let you extend them. The differences are in what gets checked, where errors land, and what comes out the other end.

| Approach | How you add vocabulary | What is checked | Where a domain error lands |
| --- | --- | --- | --- |
| **JSON or YAML with a schema** | Add fields to the schema | The shape of the data | In a validator, after the file is written. References are strings |
| **Configuration languages** (CUE, Pkl, Dhall, Nickel) | Types and constraints over data | Strong checks on values | At the value. You cannot add a new form or a new binding rule |
| **A builder in a typed language** (TypeScript, Kotlin) | Functions and types | Whatever the host's types can express | A type error at the call, or a runtime validation after |
| **Lisp macros** (Clojure, Common Lisp, Scheme) | Macros that rewrite code | Whatever the macro author validates by hand | Often in the expanded code, unless the macro does the work |
| **Rust procedural macros** | Compile-time code over tokens | The generated Rust | At the right span if the macro author carries spans through |
| **Racket `#lang`, Turnstile** | A whole language as a library | Whatever the language author builds | Wherever the author reports it. Tied to the Racket runtime |
| **A `Prelude` in Haskell or Elm** | Functions and types imported by default | The host language's types | It cannot add syntax or rules, only names |
| **A Forma prelude** | Typed forms in a source file | Slot types, declared and referenced names, your `:check`, and the output against `:ir` | At the slot in the author's source, under your code |

A few of these deserve a closer look.

**Macros.** A Lisp macro is the nearest ancestor. It also lets a library add a form. The difference is that a macro is a function from code to code, and the language does not know what its arguments mean. A Forma form declares its slots and their types, so the checker, the editor, and the documentation all read the same description. Forma has macros too, and a prelude can use them; forms are for the cases where you want the vocabulary checked.

**Builders.** A careful TypeScript builder that emits the same data gets you a good part of this with tools your team already knows. It runs out when a construct needs to introduce a name, or when the error you want is not one the host's type system can phrase. The [homepage notes](/#for-engineers) set out that comparison in more detail, including what would settle it.

**Haskell's `Prelude`.** The name is borrowed, and the idea of "the vocabulary you start with" is the same. A Haskell or Elm prelude supplies functions and types. A Forma prelude can also supply forms, which is why changing it changes the language.

**Racket.** Racket's languages-as-libraries is the closest idea in spirit, and more mature. Forma's bet is narrower: typed forms that produce plain data, in an engine that runs in Node and in the browser.

## What it does not do

- **It is pre-alpha.** Syntax, commands, and file formats still change. [Publishing](/publishing) records what each release promises.
- **A `:check` is code you wrote.** Forma checks the data a form produces against its `:ir` type. It does not prove that your rule is the right rule.
- **It checks structure, not judgment.** A prelude can require that an escalation names somebody. It cannot tell you whether three days is a fair deadline.
- **Your reviewers have to read parentheses.** That is a real cost, and the reason the output is plain data that needs no Forma to read.

## Where to go next

- [Writing a form](/writing-a-form) covers every option a form accepts, including repairs, child forms, and scope.
- The [email prelude](/preludes/email) is a complete rule language in one form, three types, and six functions.
- The [catalog](/preludes/) lists every prelude in the repository with a reference generated from its source.
- <a href="/playground/custom" target="_self">Your DSL</a> opens a prelude and a program side by side in the browser.
