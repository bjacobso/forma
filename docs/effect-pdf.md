---
layout: home
title: Forma for Effect PDF
description: Declarative typed documents and invoices in a Forma prelude. Check document, page, section, and table structure with typed data bindings before anything renders.
sidebar: false
aside: false
pageClass: forma-index forma-effect-pdf
---

<div class="forma-home">

<header class="fh-hero" aria-labelledby="hero-title">
<div class="fh-hero__copy">
<p class="fh-eyebrow">Forma for Effect PDF · pre-alpha exploration</p>
<h1 id="hero-title">Typed documents and invoices, checked before they render.</h1>
<p class="fh-lead">Invoices, statements, and compliance packets combine layout trees with structured business data—usually held together by untyped templates and headless browser glue. <code>@forma/effect-pdf</code> is a pre-alpha Forma prelude that defines <code>document</code>, <code>page</code>, <code>section</code>, and <code>table</code> with checked data bindings. Prelude checking and IR projection run live in the browser sandbox today; PDF generation and live Preview Portal rendering are planned.</p>
<div class="fh-actions">
<a class="fh-button fh-button--primary" href="/playground/sandbox/effect-pdf" target="_self">Open Effect PDF sandbox <span aria-hidden="true">→</span></a>
<a class="fh-button" href="#structure">Read the document forms <span aria-hidden="true">↓</span></a>
<a class="fh-button" href="#limits">Read the limits first</a>
</div>
</div>
<div class="fh-hero__side">
<div class="fh-window fh-window--art">
<div class="fh-window__bar" aria-hidden="true"><span class="fh-window__dots"><i></i><i></i><i></i></span><span>invoice.lisp → Document IR → PDF</span></div>

<pre class="fh-ascii" v-pre aria-label="Forma document, page, section, and table declarations with checked data bindings are read, projected, and checked into Document IR today, with live Preview Portal rendering and PDF output planned."><span class="fh-ascii__code">(document invoice :data Invoice
  (page :size :letter
    (section :title "Summary" …)
    (table   :rows  :lines   …)))</span>
   │
   │  <b>read</b> → <b>project</b> → <b>check</b> → <b>IR</b>
   ▼
<span class="fh-ascii__code">Canonical Document IR  (checked today)
   └─→ Preview Portal &amp; PDF  (planned)</span></pre>

</div>
<p class="fh-hero__note">Pre-alpha exploration · live Preview Portal rendering is planned · <a href="/playground/sandbox/effect-pdf" target="_self">open sandbox</a></p>
</div>
</header>

<section class="fh-section" aria-labelledby="problem-heading">
<div class="fh-section__head">
<p class="fh-label"><span>00</span> The problem</p>
<h2 id="problem-heading">Broken invoices shouldn't be discovered by a customer.</h2>
<p>Document pipelines usually scatter schema definitions, HTML templates, and PDF rendering scripts across separate layers. Rename a field on an invoice record or mistype a table column, and the template renders <code>undefined</code> or a blank total. <strong>Forma makes document structure and data bindings part of one checked tree</strong>, so mismatches fail at the line you wrote.</p>
</div>
<ol class="fh-xray" aria-label="Template pipeline pieces and the Forma prelude forms that replace them">
<li class="fh-xray__root" aria-hidden="true">invoice/</li>
<li class="fh-tone-teal"><a href="#structure"><span class="fh-xray__branch" aria-hidden="true">├──</span><span class="fh-xray__file">doc.tsx</span><code>&lt;Document title={…}&gt;</code><span class="fh-xray__kind">← root contract</span><span class="fh-xray__form">document</span></a></li>
<li class="fh-tone-blue"><a href="#structure"><span class="fh-xray__branch" aria-hidden="true">├──</span><span class="fh-xray__file">page.tsx</span><code>&lt;Page size="LETTER"&gt;</code><span class="fh-xray__kind">← sheet</span><span class="fh-xray__form">page</span></a></li>
<li class="fh-tone-amber"><a href="#structure"><span class="fh-xray__branch" aria-hidden="true">├──</span><span class="fh-xray__file">header.tsx</span><code>&lt;Section&gt;{invoice.customer}&lt;/Section&gt;</code><span class="fh-xray__kind">← block</span><span class="fh-xray__form">section</span></a></li>
<li class="fh-tone-red"><a href="#structure"><span class="fh-xray__branch" aria-hidden="true">└──</span><span class="fh-xray__file">lines.tsx</span><code>rows.map(r =&gt; &lt;Row … /&gt;)</code><span class="fh-xray__kind">← bound rows</span><span class="fh-xray__form">table</span></a></li>
</ol>
</section>

<section id="structure" class="fh-spread fh-tone-teal" aria-labelledby="structure-heading">
<header class="fh-spread__head">
<span class="fh-spread__index" aria-hidden="true">01</span>
<div>
<p class="fh-spread__kicker">Document vocabulary</p>
<h2 id="structure-heading" class="fh-spread__name"><span>(</span>document / page / section / table<span>)</span></h2>
</div>
<span class="fh-status is-live">Sandbox · Checked prelude</span>
</header>
<div class="fh-spread__body">
<div class="fh-spread__story">
<p class="fh-spread__title">Layout and data bindings checked together.</p>
<p>In the sandbox, <code>@forma/effect-pdf</code> defines <code>document</code>, <code>page</code>, <code>section</code>, and <code>table</code> as ordinary prelude forms. Each form declares its allowed children, page options, and typed data bindings.</p>
<p>Because document trees are pure declarations, they cannot perform ambient I/O or fetch records mid-render. All data enters through explicit typed bindings, and the compiler projects the verified tree into canonical Document IR.</p>
</div>
<div class="fh-window">
<div class="fh-window__bar"><span>src/invoice.lisp</span><span>exploratory prelude sketch</span></div>

```lisp fragment
(type LineItem
  {:sku String :qty Int :unit-cents Int})

(type Invoice
  {:number String
   :customer String
   :lines (List LineItem)
   :total-cents Int})

(document customer-invoice
  :data Invoice
  (page :size :letter
    (section :title "Bill To" :bind :customer)
    (table :rows :lines
      :columns [:sku :qty :unit-cents])
    (section :title "Total Due" :bind :total-cents)))
```

</div>
</div>
</section>

<section id="preview" class="fh-spread fh-tone-blue" aria-labelledby="preview-heading">
<header class="fh-spread__head">
<span class="fh-spread__index" aria-hidden="true">02</span>
<div>
<p class="fh-spread__kicker">Preview &amp; rendering</p>
<h2 id="preview-heading" class="fh-spread__name">Live Preview Portal rendering is planned.</h2>
</div>
<span class="fh-status">Planned</span>
</header>
<div class="fh-spread__body fh-spread__body--stack">
<div class="fh-spread__story fh-spread__story--wide">
<p class="fh-spread__title">What runs today vs. what comes next.</p>
<p>Today, the Effect PDF sandbox runs Forma's real typechecker over <code>src/invoice.lisp</code> and the mounted <code>@forma/effect-pdf</code> prelude. You can edit bindings, test diagnostics, and modify prelude descriptors with copy-on-write overrides.</p>
<p>Live <strong>Preview Portal</strong> rendering—turning the checked Document IR into a visual page preview and downloadable PDF bytes inside the browser—is planned, not yet implemented. The sandbox includes the Preview Portal shell to show where live rendering plugs into the checked IR pipeline.</p>
</div>
</div>
</section>

<section class="fh-section" aria-labelledby="arch-heading">
<div class="fh-section__head">
<p class="fh-label"><span>03</span> Architecture</p>
<h2 id="arch-heading">Pure document trees, decoupled from the renderer.</h2>
<p>Separating checked structure from PDF byte emission keeps templates small, reviewable, and portable across renderers.</p>
</div>
<div class="fh-facts">
<article><h3>Pure layout descriptors</h3><p><code>document</code>, <code>page</code>, <code>section</code>, and <code>table</code> are prelude forms with explicit slot types and child contracts—no arbitrary scripts inside layout.</p></article>
<article><h3>Checked data bindings</h3><p>Bindings connect sections and table columns to declared schemas so missing fields and wrong types are caught before rendering.</p></article>
<article><h3>Canonical Document IR</h3><p>Every passing document projects to structured IR that a future TypeScript or Effect PDF renderer can consume without re-parsing Lisp.</p></article>
<article><h3>Editable prelude</h3><p>Open <code>@forma/effect-pdf</code> in the sandbox file tree to see how each document form is defined and customize it live.</p></article>
</div>
</section>

<section id="limits" class="fh-section" aria-labelledby="limits-heading">
<div class="fh-section__head">
<p class="fh-label"><span>04</span> Limits</p>
<h2 id="limits-heading">What you give up, and what is not built yet.</h2>
<p>This is a pre-alpha exploration of declarative document modeling. Most of a real PDF stack sits outside it today.</p>
</div>
<div class="fh-columns">
<div class="fh-list fh-list--no">
<h3>Trade-offs</h3>
<ul>
<li><strong>Constrained layout vocabulary.</strong> Four structural forms cover invoices and statements well, not arbitrary editorial design or complex CSS grids.</li>
<li><strong>No inline logic in templates.</strong> Formatting helpers and data preparation happen in typed functions before the document tree sees them.</li>
<li><strong>Exploratory surface.</strong> Form slots and IR shapes are early prototypes and may change without compatibility guarantees.</li>
</ul>
</div>
<div class="fh-list fh-list--no">
<h3>Missing today</h3>
<ul>
<li><strong>No PDF renderer or TS emitter yet.</strong> The sandbox checks structure and projects IR; it does not emit PDF bytes or runnable TypeScript yet.</li>
<li><strong>Live Preview Portal rendering is planned.</strong> Visual page rendering and interactive sample-data previews are not implemented yet.</li>
<li><strong>No pagination or typography engine.</strong> Page breaks, widow/orphan control, font embedding, and localization formatting remain future renderer work.</li>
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
<li>Exploring typed document IR and schema-checked invoice layouts in Forma.</li>
<li>Prototyping domain-specific document forms (receipts, statements, reports) by editing the sandbox prelude.</li>
<li>Studying how pure templates can feed an Effect-managed rendering pipeline.</li>
</ul>
</div>
<div class="fh-list fh-list--no">
<h3>Not yet</h3>
<ul>
<li>Generating production PDFs or customer-facing invoices today.</li>
<li>Replacing React-PDF, Typst, LaTeX, or headless-Chromium pipelines now.</li>
<li>Teams that need live visual previews or pagination control immediately.</li>
</ul>
</div>
</div>
</section>

<section class="fh-closing" aria-labelledby="closing-heading">
<h2 id="closing-heading">Check the invoice structure in your browser.</h2>
<p>Open the Effect PDF sandbox to edit <code>src/invoice.lisp</code>, break a binding, and inspect the <code>@forma/effect-pdf</code> prelude descriptors directly.</p>
<div class="fh-actions">
<a class="fh-button fh-button--primary" href="/playground/sandbox/effect-pdf" target="_self">Open Effect PDF sandbox <span aria-hidden="true">→</span></a>
<a class="fh-button" href="/preludes">All preludes</a>
<a class="fh-button" href="/effect">Forma for Effect</a>
</div>
</section>

</div>
