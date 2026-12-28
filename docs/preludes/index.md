---
title: Preludes
description: "Every Forma prelude with a reference generated from its source. Forms and slot types come from descriptors, signatures from (: name type) declarations, and documentation from docstrings and comments."
---

# Preludes

A prelude is a Forma source file that teaches the compiler new keywords. Each `form` descriptor names a keyword's slots, their types, the IR it produces, and optionally how it emits TypeScript. Swap the prelude and you have a different language on the same checked core. New to the idea? Read [What is a prelude?](/preludes/explained) first.

Each reference page is generated from the prelude source when the site builds. Forms and slot types come from descriptors, function signatures from `(: name type)` declarations, and documentation from docstrings and the comments above each definition. Nothing is maintained separately, so a page cannot drift from its prelude.

::: info What the statuses mean
**Prototype** and **Spike** preludes run in the TypeScript engine and generate Effect TypeScript. **Stored output** means the playground shows a reviewed golden instead of recomputing it. **Conformance corpus** preludes are loaded by the conformance fixtures and the example corpus. **Protocol** preludes describe hosted wire formats.
:::

## Domain languages

<PreludeCards group="domain" />

## Core

<PreludeCards group="core" />

## Host protocols

<PreludeCards group="protocol" />

## Prelude explorations and sandboxes

These pre-alpha exploration pages pair a prelude vocabulary with an editable browser sandbox. Each sandbox mounts the prelude as a package you can inspect and modify alongside a starter module; planned preview renderers and runtimes are noted on each page.

- [Forma for Effect](/effect) · <a href="/playground/sandbox/effect" target="_self">Open Effect sandbox →</a> — schemas, tagged errors, services, operations, and layers compiled to Effect TypeScript.
- [Forma for Effect UI](/effect-ui) · <a href="/playground/sandbox/effect-ui" target="_self">Open Effect UI sandbox →</a> — Elm Architecture (`msg`, `command`, `update`, `view`, `app`) compiled to Effect UI TypeScript; live DOM preview is planned.
- [Forma for Effect Torch](/effect-torch) · <a href="/playground/sandbox/effect-torch" target="_self">Open Effect Torch sandbox →</a> — declarative `tensor`, `layer`, and `model` forms targeting `@effect-torch/core` as typed IR; runtime execution and Preview Portal rendering are planned.
- [Forma for Effect PDF](/effect-pdf) · <a href="/playground/sandbox/effect-pdf" target="_self">Open Effect PDF sandbox →</a> — declarative `document`, `page`, `section`, and `table` forms with checked data bindings; live PDF rendering in the Preview Portal is planned.
- [Forma for workflows](/workflows) · <a href="/playground/sandbox/workflows" target="_self">Open Workflows sandbox →</a> — typed `workflow`, `trigger`, and `step` automations with closed capability and error contracts; live execution and Preview Portal rendering are planned.
- [Forma for ontology modeling](/ontology) · <a href="/playground/sandbox/ontology" target="_self">Open the Ontology sandbox →</a> — pure-IR entities, links, queries, and content-addressed payload contracts using `preludes/ontology.lisp`, without TypeScript codegen.
- [Forma for email automation](/email) · <a href="/playground/sandbox/email" target="_self">Open Email sandbox →</a> — campaign routing rules with closed lanes, first-match decisions, and Effect TypeScript generation; scheduling and rate enforcement are not implemented.
- [Clojure spellings](/clojure) · <a href="/playground/sandbox/clojure" target="_self">Open Clojure sandbox →</a> — optional compatibility prelude (`forma:clojure` / `preludes/modules/clojure.lisp`) providing macro spellings (`def`, `defn`, `if-let`, threading) over canonical Forma (`define`/`fn`).

## Write your own

Start with [What is a prelude?](/preludes/explained) and [Writing a form](/writing-a-form), then read the [email prelude](/preludes/email): one form, three types, and six functions make a complete rule language. Hosts and the language server accept their own prelude paths, and [file modules](/modules) can export compile-time form libraries.

The reference generator currently lives in this site's build and is not packaged for other projects. A consumer-prelude SDK is on the [roadmap](/roadmap).
