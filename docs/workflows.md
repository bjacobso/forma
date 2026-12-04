---
layout: home
title: Forma for Workflows
description: Zapier and Workato-style automations in a typed Lisp prelude. Checked step-to-step dataflow, closed capability and error sets, and reviewable agent-authored workflows.
sidebar: false
aside: false
pageClass: forma-index forma-workflows
---

<div class="forma-home">

<header class="fh-hero" aria-labelledby="hero-title">
<div class="fh-hero__copy">
<p class="fh-eyebrow">Forma for Workflows · pre-alpha exploration</p>
<h1 id="hero-title">Typed automations you can review before they run.</h1>
<p class="fh-lead">Business automations wire billing, support, and chat together—and increasingly, AI agents author or edit them. <code>@forma/workflows</code> is a pre-alpha Forma prelude for Zapier and Workato-style flows with typed step-to-step dataflow and closed capability and error sets, so every Stripe refund or Slack alert is visible in the contract. Prelude checking runs live in the browser sandbox today; durable execution and live Preview Portal runs are planned.</p>
<div class="fh-actions">
<a class="fh-button fh-button--primary" href="/playground/sandbox/workflows" target="_self">Open Workflows sandbox <span aria-hidden="true">→</span></a>
<a class="fh-button" href="#contracts">Read the workflow forms <span aria-hidden="true">↓</span></a>
<a class="fh-button" href="#limits">Read the limits first</a>
</div>
</div>
<div class="fh-hero__side">
<div class="fh-window fh-window--art">
<div class="fh-window__bar" aria-hidden="true"><span class="fh-window__dots"><i></i><i></i><i></i></span><span>refund-flow.lisp → Workflow IR</span></div>

<pre class="fh-ascii" v-pre aria-label="A workflow declares closed capabilities Stripe and Slack and closed error sets. A trigger feeds typed data through issue-refund and notify-ops steps into checked Workflow IR."><span class="fh-ascii__code">trigger: refund-requested (RefundEvent)
   │
   ▼  [Stripe]  errors: [RefundFailed]
step: issue-refund  → RefundReceipt
   │
   ▼  [Slack]   errors: [SlackUnavailable]
step: notify-ops    → NotificationId</span>
   │
   │  <b>read</b> → <b>project</b> → <b>check</b> → <b>IR</b>
   ▼
<span class="fh-ascii__code">Closed capability &amp; error contract</span></pre>

</div>
<p class="fh-hero__note">Pre-alpha exploration · editable prelude in the <a href="/playground/sandbox/workflows" target="_self">sandbox</a></p>
</div>
</header>

<section class="fh-section" aria-labelledby="problem-heading">
<div class="fh-section__head">
<p class="fh-label"><span>00</span> The problem</p>
<h2 id="problem-heading">Automations fail quietly when capabilities are invisible.</h2>
<p>Visual workflow tools store logic in sprawling JSON blobs; hand-written glue scripts import arbitrary SDKs and swallow errors. When a human—or an AI agent—edits a refund automation, reviewers cannot tell at a glance what external services the flow can touch or which failures are handled. <strong>Forma makes triggers, steps, capabilities, and error sets part of the checked source</strong>.</p>
</div>
<ol class="fh-xray" aria-label="Automation pieces and the Forma workflow forms that replace them">
<li class="fh-xray__root" aria-hidden="true">refund-flow/</li>
<li class="fh-tone-blue"><a href="#contracts"><span class="fh-xray__branch" aria-hidden="true">├──</span><span class="fh-xray__file">webhook.ts</span><code>app.post("/stripe/refund", …)</code><span class="fh-xray__kind">← entry event</span><span class="fh-xray__form">trigger</span></a></li>
<li class="fh-tone-teal"><a href="#contracts"><span class="fh-xray__branch" aria-hidden="true">├──</span><span class="fh-xray__file">steps.ts</span><code>await stripe.refunds.create(…)</code><span class="fh-xray__kind">← typed step</span><span class="fh-xray__form">step</span></a></li>
<li class="fh-tone-red"><a href="#contracts"><span class="fh-xray__branch" aria-hidden="true">├──</span><span class="fh-xray__file">errors.ts</span><code>try { … } catch (e: unknown)</code><span class="fh-xray__kind">← closed errors</span><span class="fh-xray__form">errors</span></a></li>
<li class="fh-tone-amber"><a href="#contracts"><span class="fh-xray__branch" aria-hidden="true">└──</span><span class="fh-xray__file">flow.json</span><code>nodes + edges + credentials</code><span class="fh-xray__kind">← contract</span><span class="fh-xray__form">workflow</span></a></li>
</ol>
</section>

<section id="contracts" class="fh-spread fh-tone-blue" aria-labelledby="contracts-heading">
<header class="fh-spread__head">
<span class="fh-spread__index" aria-hidden="true">01</span>
<div>
<p class="fh-spread__kicker">Workflow contracts</p>
<h2 id="contracts-heading" class="fh-spread__name"><span>(</span>workflow / trigger / step<span>)</span></h2>
</div>
<span class="fh-status is-live">Sandbox · Checked prelude</span>
</header>
<div class="fh-spread__body">
<div class="fh-spread__story">
<p class="fh-spread__title">Every capability and failure is declared up front.</p>
<p><code>@forma/workflows</code> defines <code>workflow</code>, <code>trigger</code>, and <code>step</code> as prelude forms. Each step names the capability it uses (such as <code>Stripe</code> or <code>Slack</code>), the typed value it expects from earlier steps, and the errors it can raise.</p>
<p>A workflow cannot call an undeclared connector or pass an unverified payload into the next step. If a step adds a new service or error, the workflow's contract must reflect it, making privilege escalation impossible to hide in a diff.</p>
</div>
<div class="fh-window">
<div class="fh-window__bar"><span>src/refund-flow.lisp</span><span>exploratory prelude sketch</span></div>

```lisp fragment
(workflow refund-and-notify
  :capabilities [Stripe Slack]
  :errors [RefundFailed SlackUnavailable]
  (trigger refund-requested
    :source :stripe-webhook
    :payload RefundEvent)
  (step issue-refund
    :uses Stripe
    :input refund-requested
    :output RefundReceipt
    :errors [RefundFailed])
  (step notify-ops
    :uses Slack
    :input issue-refund
    :output NotificationId
    :errors [SlackUnavailable]))
```

</div>
</div>
</section>

<section id="agents" class="fh-spread fh-tone-amber" aria-labelledby="agents-heading">
<header class="fh-spread__head">
<span class="fh-spread__index" aria-hidden="true">02</span>
<div>
<p class="fh-spread__kicker">Agent-authored automations</p>
<h2 id="agents-heading" class="fh-spread__name">Small enough to diff. Strict enough to gate.</h2>
</div>
<span class="fh-status">Exploration</span>
</header>
<div class="fh-spread__body fh-spread__body--stack">
<div class="fh-spread__story fh-spread__story--wide">
<p class="fh-spread__title">Review the contract, not a thousand lines of glue.</p>
<p>When an AI agent proposes a new Zapier-style automation, the hardest part is trusting what it can touch. Because Forma has no ambient HTTP or arbitrary npm imports inside workflow logic, the declared capability list is an honest boundary. Reviewers see the entire trigger-to-step dataflow in a single short file.</p>
<p>Today, the sandbox checks the prelude descriptors and starter flow live in your browser. Durable execution, connector adapters, live Preview Portal flow runs, and dry-run replay journals (proposed in <a href="https://github.com/bjacobso/forma/blob/main/docs/rfcs/0012-checked-evaluation.md">RFC 0012</a> and <a href="https://github.com/bjacobso/forma/blob/main/docs/rfcs/0016-host-call-journals.md">RFC 0016</a>) are planned rather than shipped.</p>
</div>
</div>
</section>

<section class="fh-section" aria-labelledby="arch-heading">
<div class="fh-section__head">
<p class="fh-label"><span>03</span> Architecture</p>
<h2 id="arch-heading">Checked orchestration as a prelude.</h2>
<p>The workflow vocabulary lives in a package prelude, separate from whatever durable runner executes the IR.</p>
</div>
<div class="fh-facts">
<article><h3>Closed capability sets</h3><p>Every connector—<code>Stripe</code>, <code>Slack</code>, or an internal API—is an explicit capability. Undeclared calls are rejected at check time.</p></article>
<article><h3>Step-to-step dataflow</h3><p>Triggers and steps declare typed inputs and outputs so payload mismatches fail at the offending step rather than mid-run.</p></article>
<article><h3>Canonical Workflow IR</h3><p>Verified workflows project to structured IR suitable for static policy checks, approval gates, or future Effect-based runners.</p></article>
<article><h3>Copy-on-write sandbox</h3><p>Inspect and edit <code>@forma/workflows</code> directly in the browser sandbox to prototype your own triggers, connectors, or error policies.</p></article>
</div>
</section>

<section id="limits" class="fh-section" aria-labelledby="limits-heading">
<div class="fh-section__head">
<p class="fh-label"><span>04</span> Limits</p>
<h2 id="limits-heading">What you give up, and what is not built yet.</h2>
<p>This is a pre-alpha exploration of workflow contracts. The runtime and connector ecosystem are not built yet.</p>
</div>
<div class="fh-columns">
<div class="fh-list fh-list--no">
<h3>Trade-offs</h3>
<ul>
<li><strong>No drag-and-drop canvas.</strong> Workflows are authored and reviewed as typed Lisp source rather than a visual node editor.</li>
<li><strong>Closed connector surface.</strong> Calling a new SaaS API requires declaring its capability and implementing its adapter in host code.</li>
<li><strong>Exploratory syntax.</strong> The <code>@forma/workflows</code> prelude is a prototype and will evolve as branching, retries, and compensation are designed.</li>
</ul>
</div>
<div class="fh-list fh-list--no">
<h3>Missing today</h3>
<ul>
<li><strong>No durable execution engine.</strong> Forma does not schedule webhooks, persist step state, enforce idempotency keys, or run retries yet.</li>
<li><strong>No TypeScript emitter or live connectors.</strong> The sandbox checks the prelude and projects IR; Stripe and Slack adapters are not generated or executed.</li>
<li><strong>Preview Portal runs are planned.</strong> Interactive flow visualization and dry-run stepping in the Preview Portal are not implemented yet.</li>
</ul>
</div>
</div>
</section>

<section class="fh-section" aria-labelledby="fit-heading">
<div class="fh-section__head">
<p class="fh-label"><span>05</span> Fit</p>
<h2 id="fit-heading">When to try it.</h2>
</div>
<div class="fh-columns">
<div class="fh-list fh-list--yes">
<h3>Worth trying</h3>
<ul>
<li>Exploring typed, capability-bounded workflow specs for agent-authored automations.</li>
<li>Prototyping custom trigger and step descriptors in the browser sandbox.</li>
<li>Comparing pure workflow IR against hand-written Effect operations or email rules.</li>
</ul>
</div>
<div class="fh-list fh-list--no">
<h3>Not yet</h3>
<ul>
<li>Replacing Zapier, Workato, Temporal, or Inngest in production today.</li>
<li>Running live webhooks, OAuth token refreshes, or durable retries.</li>
<li>Teams that need generated connector code or visual monitoring now.</li>
</ul>
</div>
</div>
</section>

<section class="fh-closing" aria-labelledby="closing-heading">
<h2 id="closing-heading">Inspect the contract, then try to widen it.</h2>
<p>Open the Workflows sandbox to edit <code>src/refund-flow.lisp</code> alongside the mounted <code>@forma/workflows</code> prelude and watch how capability and step checks behave.</p>
<div class="fh-actions">
<a class="fh-button fh-button--primary" href="/playground/sandbox/workflows" target="_self">Open Workflows sandbox <span aria-hidden="true">→</span></a>
<a class="fh-button" href="/email">Forma for email</a>
<a class="fh-button" href="/effect">Forma for Effect</a>
</div>
</section>

</div>
