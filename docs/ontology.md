---
layout: home
title: Forma for Ontology
description: Pure-IR domain modeling with preludes/ontology.lisp. Declare entities, relations, seeds, links, and typed queries with content-addressed payload contracts and zero TypeScript codegen required.
sidebar: false
aside: false
pageClass: forma-index forma-ontology
---

<div class="forma-home">

<header class="fh-hero" aria-labelledby="hero-title">
<div class="fh-hero__copy">
<p class="fh-eyebrow">Forma for Ontology · shipped prelude · pre-alpha</p>
<h1 id="hero-title">Pure-IR domain modeling, with zero codegen required.</h1>
<p class="fh-lead">Not every Forma program compiles to TypeScript. <code>preludes/ontology.lisp</code> is a shipped prelude for modeling entities, relations, seed records, links, and typed queries directly into canonical, content-addressed IR validated against payload contracts. Define a Salesforce or CRM-style domain once and hand verified IR straight to any host.</p>
<div class="fh-actions">
<a class="fh-button fh-button--primary" href="/playground/sandbox/ontology" target="_self">Open the Ontology sandbox <span aria-hidden="true">→</span></a>
<a class="fh-button" href="#crm">See a checked CRM model <span aria-hidden="true">↓</span></a>
<a class="fh-button" href="/preludes/ontology">Ontology prelude reference</a>
</div>
</div>
<div class="fh-hero__side">
<div class="fh-window fh-window--art">
<div class="fh-window__bar" aria-hidden="true"><span class="fh-window__dots"><i></i><i></i><i></i></span><span>crm.lisp → Canonical Domain IR</span></div>

<pre class="fh-ascii" v-pre aria-label="Ontology declarations for entities, relations, seeds, links, and queries are read, projected, and checked directly into content-addressed Domain IR with zero TypeScript codegen."><span class="fh-ascii__code">(entity   Account     {…})
(relation ForAccount  Opportunity Account {})
(seed     Account     "account:acme" {…})
(link     ForAccount  "opp:renewal" "account:acme" {})
(query    open-deals  :from Opportunity :where …)</span>
   │
   │  <b>read</b> → <b>project</b> → <b>check</b> → <b>validate</b>
   ▼
<span class="fh-ascii__code">Content-Addressed Domain IR
(zero TypeScript codegen required)</span></pre>

</div>
<p class="fh-hero__note">Shipped in <code>preludes/ontology.lisp</code> · <a href="/preludes/ontology">generated reference</a></p>
</div>
</header>

<section class="fh-section" aria-labelledby="problem-heading">
<div class="fh-section__head">
<p class="fh-label"><span>00</span> The problem</p>
<h2 id="problem-heading">Domain models shouldn't be trapped inside one language's ORM.</h2>
<p>In a typical CRM or operational app, your domain graph is split across database migrations, ORM classes, seed fixtures, and ad-hoc query strings. Nothing checks that a seed record matches its schema, that a link connects the right entity types, or that a query filters on a real field. <strong><code>preludes/ontology.lisp</code> checks the whole graph together and emits portable IR</strong> instead of tying you to a single target runtime.</p>
</div>
<ol class="fh-xray" aria-label="CRM domain concepts and the ontology prelude forms that declare them">
<li class="fh-xray__root" aria-hidden="true">crm/</li>
<li class="fh-tone-teal"><a href="#crm"><span class="fh-xray__branch" aria-hidden="true">├──</span><span class="fh-xray__file">accounts.sql</span><code>CREATE TABLE account (name TEXT, …)</code><span class="fh-xray__kind">← schema</span><span class="fh-xray__form">entity</span></a></li>
<li class="fh-tone-blue"><a href="#crm"><span class="fh-xray__branch" aria-hidden="true">├──</span><span class="fh-xray__file">relations.sql</span><code>FOREIGN KEY (account_id) REFERENCES …</code><span class="fh-xray__kind">← typed edge</span><span class="fh-xray__form">relation</span></a></li>
<li class="fh-tone-amber"><a href="#crm"><span class="fh-xray__branch" aria-hidden="true">├──</span><span class="fh-xray__file">fixtures.json</span><code>{ "id": "account:acme", … }</code><span class="fh-xray__kind">← checked data</span><span class="fh-xray__form">seed / link</span></a></li>
<li class="fh-tone-red"><a href="#crm"><span class="fh-xray__branch" aria-hidden="true">└──</span><span class="fh-xray__file">pipeline.sql</span><code>SELECT title FROM opportunity WHERE …</code><span class="fh-xray__kind">← scoped read</span><span class="fh-xray__form">query</span></a></li>
</ol>
</section>

<section id="crm" class="fh-spread fh-tone-teal" aria-labelledby="crm-heading">
<header class="fh-spread__head">
<span class="fh-spread__index" aria-hidden="true">01</span>
<div>
<p class="fh-spread__kicker">Live-checked CRM model</p>
<h2 id="crm-heading" class="fh-spread__name"><span>(</span>entity / relation / seed / link / query<span>)</span></h2>
</div>
<span class="fh-status is-live">Shipped · Ontology prelude</span>
</header>
<div class="fh-spread__body">
<div class="fh-spread__story">
<p class="fh-spread__title">Schemas, instances, and queries checked in one file.</p>
<p>This CRM example is checked live against the bundled <code>preludes/ontology.lisp</code> prelude. <code>entity</code> declares <code>Account</code>, <code>Contact</code>, and <code>Opportunity</code> schemas. <code>relation</code> declares typed edges between them.</p>
<p><code>seed</code> validates every record field against its entity schema (including defaults and required attributes). <code>query</code> brings the entity's fields into scope so <code>:where</code> and <code>:select</code> reject unknown columns or type mismatches. In full ontology elaboration, <code>link</code> also validates relation instances against the declared source and target entity types.</p>
</div>
<div class="fh-window">
<div class="fh-window__bar"><span>crm.lisp</span><span>checked against preludes/ontology.lisp</span></div>

```lisp preludes=ontology
(entity Account
  {:name String
   :tier String
   :arr Int})

(entity Contact
  {:name String
   :email String})

(entity Opportunity
  {:title String
   :stage String
   :amount Int})

(relation WorksAt Contact Account {:role String})
(relation ForAccount Opportunity Account {})

(seed Account "account:acme"
  {:name "Acme Corp"
   :tier "enterprise"
   :arr 120000})

(seed Contact "contact:ada"
  {:name "Ada Lovelace"
   :email "ada@acme.example"})

(seed Opportunity "opp:renewal"
  {:title "Annual Renewal"
   :stage "proposal"
   :amount 120000})

(query enterprise-deals
  :from Opportunity
  :where (>= amount 50000)
  :select [title stage amount])
```

</div>
</div>
</section>

<section id="ir" class="fh-spread fh-tone-blue" aria-labelledby="ir-heading">
<header class="fh-spread__head">
<span class="fh-spread__index" aria-hidden="true">02</span>
<div>
<p class="fh-spread__kicker">Pure IR &amp; payload contracts</p>
<h2 id="ir-heading" class="fh-spread__name">Zero TypeScript codegen required.</h2>
</div>
<span class="fh-status is-live">Shipped · Conformance corpus</span>
</header>
<div class="fh-spread__body fh-spread__body--stack">
<div class="fh-spread__story fh-spread__story--wide">
<p class="fh-spread__title">The IR is the deliverable.</p>
<p>Unlike <a href="/effect">Forma for Effect</a>, an ontology program does not need a TypeScript backend to be useful. Every form in <code>preludes/ontology.lisp</code> declares its exact IR shape—<code>EntityIR</code>, <code>RelationIR</code>, <code>RecordIR</code>, <code>LinkIR</code>, <code>QueryIR</code>—and validates its output against <code>domain-payload</code> artifact contracts.</p>
<p>Artifacts are canonical and content-addressed, so a host application, database loader, or structural workbench can verify, diff, cache, and interpret the domain graph directly without running a code generator or embedding a Lisp evaluator at runtime.</p>
</div>
</div>
</section>

<section class="fh-section" aria-labelledby="beyond-heading">
<div class="fh-section__head">
<p class="fh-label"><span>03</span> Beyond entities</p>
<h2 id="beyond-heading">Everything else in preludes/ontology.lisp.</h2>
<p>The ontology prelude is tested across the repository's conformance fixtures and example corpus, and includes higher-level domain vocabulary alongside schemas and queries.</p>
</div>
<div class="fh-facts">
<article><h3>Typed relations &amp; links</h3><p><code>relation</code> names source and target entities plus edge attributes. <code>link</code> validates endpoint IDs and edge fields against the relation declaration.</p></article>
<article><h3>Scoped queries</h3><p><code>query</code> injects entity attributes into <code>:where</code> scope as typed bindings and computes the query's result row type from <code>:select</code>.</p></article>
<article><h3>Identity &amp; permissions</h3><p><code>identity</code> and <code>permission</code> declare roles, groups, and allow/deny policies over actions and entity schemas in the same checked IR.</p></article>
<article><h3>Process graphs</h3><p><code>process</code>, <code>node</code>, and <code>edge</code> declare entity-triggered DAGs with compile-time checks for duplicate nodes, unknown endpoints, and dependency cycles.</p></article>
</div>
</section>

<section id="limits" class="fh-section" aria-labelledby="limits-heading">
<div class="fh-section__head">
<p class="fh-label"><span>04</span> Limits</p>
<h2 id="limits-heading">What you give up, and what is outside Forma.</h2>
<p>Forma checks and projects the domain model; storing and executing it belongs to your host.</p>
</div>
<div class="fh-columns">
<div class="fh-list fh-list--no">
<h3>Trade-offs</h3>
<ul>
<li><strong>No bundled database or query engine.</strong> Forma validates <code>query</code> expressions and emits <code>QueryIR</code>; executing queries against Postgres, SQLite, or an in-memory store is the host's job.</li>
<li><strong>No automatic ORM or TypeScript codegen.</strong> Pure-IR workflows intentionally avoid code generation; if you want generated Effect TypeScript services, use <a href="/effect">Forma for Effect</a>.</li>
<li><strong>Pre-alpha IR evolution.</strong> <code>preludes/ontology.lisp</code> and its payload contracts are actively refined as the conformance corpus grows.</li>
</ul>
</div>
<div class="fh-list fh-list--no">
<h3>Missing today</h3>
<ul>
<li><strong>Schema migrations.</strong> Content-addressed artifacts make schema diffs inspectable, but Forma does not generate SQL migrations or backfill scripts.</li>
<li><strong>Multi-entity joins in <code>query</code>.</strong> The <code>query</code> form reads over one <code>:from</code> entity; richer relational or Datalog query execution depends on host support.</li>
<li><strong>Live runtime preview.</strong> The ontology sandbox checks and inspects your domain model and prelude, without a built-in database browser or Preview Portal runtime.</li>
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
<li>Platforms and hosts that want a single checked, content-addressed domain IR for schemas, links, permissions, and queries.</li>
<li>Modeling CRM, operations, or knowledge-graph domains where seed data and links must be validated at compile time.</li>
<li>Teams building custom domain preludes on top of Forma's descriptor and artifact pipeline.</li>
</ul>
</div>
<div class="fh-list fh-list--no">
<h3>Not yet</h3>
<ul>
<li>Teams looking for an out-of-the-box database, migration runner, or GraphQL/REST server.</li>
<li>Projects that want generated TypeScript ORM models from an ontology file today.</li>
<li>Production schemas that require long-term binary IR stability guarantees.</li>
</ul>
</div>
</div>
</section>

<section class="fh-closing" aria-labelledby="closing-heading">
<h2 id="closing-heading">Model the domain, then inspect the prelude.</h2>
<p>Open the Ontology sandbox to edit a CRM model against <code>preludes/ontology.lisp</code>, or browse the generated prelude reference for every form and IR contract.</p>
<div class="fh-actions">
<a class="fh-button fh-button--primary" href="/playground/sandbox/ontology" target="_self">Open the Ontology sandbox <span aria-hidden="true">→</span></a>
<a class="fh-button" href="/preludes/ontology">Ontology prelude reference</a>
<a class="fh-button" href="/domain-modeling">Domain modeling guide</a>
<a class="fh-button" href="/effect">Forma for Effect</a>
</div>
</section>

</div>
