---
layout: home
title: Forma
titleTemplate: false
description: Forma is an experimental typed Lisp. Write the vocabulary and typing rules of a small language in Forma itself, then change a rule and observe what the checker accepts.
sidebar: false
aside: false
pageClass: forma-index
---

<div class="forma-home">

<LiterateHomepage />

<section class="fh-statement" aria-labelledby="problem-heading">
<p class="fh-eyebrow">A note on the name</p>
<h2 id="problem-heading" class="fh-statement__question"><i lang="la">forma</i> <span>Latin noun · form, shape, figure</span></h2>
<p>The <a href="https://logeion.uchicago.edu/forma">Latin word</a> gives us a useful question. What is the shape of a program? You can draw its parentheses as a tree. You cannot see from the branches alone whether a name is in scope, a condition has a Boolean type, or an operation may write to a console.</p>
<p>In <a href="https://www-formal.stanford.edu/jmc/recursive.pdf">his 1960 paper on Lisp</a>, John McCarthy described how to represent a function as a symbolic expression and apply it to arguments. The apparatus that computes can itself be written down and examined.</p>
<p>Forma takes up a narrower question about checking. How much of a language can we describe inside a library? A library called a <strong>prelude</strong> can introduce a new form, say which names it binds, constrain its arguments and describe the data it produces. The compiler supplies the machinery that enforces those declarations.</p>
</section>

<section id="preludes" class="fh-section" aria-labelledby="preludes-heading">
<div class="fh-section__split">
<div>
<p class="fh-label">Preludes</p>
<h2 id="preludes-heading">Languages built on Forma.</h2>
</div>
<p>Each prelude is one source file. Its reference page is generated from that file: forms, slot types, signatures, and the comments its author wrote.</p>
</div>

<PreludeCards :slugs="['email', 'http-api', 'elm', 'ontology', 'ui', 'kernel']" />

<p class="fh-more">Plus <code>viewspec</code>, <code>system</code>, <code>compiler</code>, and six host protocol preludes. <a href="/preludes/">All preludes →</a></p>
<p class="fh-more">Prelude explorations (pre-alpha prototypes with editable browser sandboxes): <a href="/effect">Effect</a> (<a href="/playground/sandbox/effect" target="_self">sandbox</a>), <a href="/effect-ui">Effect UI</a> (<a href="/playground/sandbox/effect-ui" target="_self">sandbox</a>), <a href="/effect-torch">Effect Torch</a> (<a href="/playground/sandbox/effect-torch" target="_self">sandbox</a>), <a href="/effect-pdf">Effect PDF</a> (<a href="/playground/sandbox/effect-pdf" target="_self">sandbox</a>), <a href="/workflows">Workflows</a> (<a href="/playground/sandbox/workflows" target="_self">sandbox</a>), <a href="/ontology">Ontology</a> (<a href="/playground/sandbox/ontology" target="_self">sandbox</a>), <a href="/email">Email automation</a> (<a href="/playground/sandbox/email" target="_self">sandbox</a>), and <a href="/clojure">Clojure spellings</a> (<a href="/playground/sandbox/clojure" target="_self">sandbox</a>).</p>

<div class="fh-kit">
<div>
<p class="fh-label">For prelude authors</p>
<h2>Write a prelude. Get a language.</h2>
<p class="fh-lead">Descriptors are the single source for a keyword. The checker, the editor, and the reference read the same form, so a domain language gets its tooling from the prelude you already wrote.</p>
<div class="fh-actions">
<a class="fh-button fh-button--primary" href="/writing-a-form">Write your first form</a>
<a class="fh-button" href="/preludes/email">Read a generated reference</a>
</div>
</div>
<ul class="fh-checklist" aria-label="What a prelude author gets today, and what is planned">
<li><span><strong>Checked programs</strong>Slot types, Hindley–Milner inference, and effect sets for every use of a form.</span><em>engine</em></li>
<li><span><strong>Literate Markdown</strong>Write prose and fenced <code>forma</code> blocks in <code>.forma.md</code> with exact line/column diagnostics and lossless formatting.</span><em>engine</em></li>
<li><span><strong>Generated reference</strong>Forms, slots, types, and signatures with their doc comments, built from the source.</span><em>this site</em></li>
<li><span><strong>Live playground</strong>The browser compiler runs prelude vocabularies such as email rules and Effect UI commands.</span><em>@forma-language/forma</em></li>
<li><span><strong>Refined contracts</strong><code>:pattern</code>, <code>:min-length</code>, <code>:min</code>, and <code>:max</code> on IR fields, checked where the author wrote them and generated as Schema filters.</span><em>engine</em></li>
<li><span><strong>Modules and packages</strong>Explicit imports and exports, <code>forma.json</code>, a verified <code>forma.lock</code>, and committed vendor sources. <a href="/modules">File modules</a></span><em>engine</em></li>
<li><span><strong>Editor support</strong>Diagnostics, hover, and workspace search by name, documentation, or IR type.</span><em>language server</em></li>
<li class="is-planned"><span><strong>Diagnostic catalog</strong>Stable codes with an explanation page for each.</span><em>RFC 0017</em></li>
<li class="is-planned"><span><strong>Tests in Forma</strong>Example programs that assert their own results.</span><em>RFC 0015</em></li>
<li class="is-planned"><span><strong>Consumer-prelude SDK</strong>Packaging, checking, and documenting a prelude outside this repository.</span><em>roadmap</em></li>
</ul>
</div>
</section>

<section class="fh-section" aria-labelledby="examples-heading">
<div class="fh-section__head">
<p class="fh-label">Examples</p>
<h2 id="examples-heading">See the compiler show its work.</h2>
<p>Edit the source and step through each compiler pass in your browser. Preview examples label any output that comes from a stored golden.</p>
</div>
<div class="fh-examples">
<a href="/playground/demo/entities" target="_self"><span>Domain languages</span><strong>Keywords are library code</strong><small>A prelude defines <code>entity</code>; the source elaborates into typed IR.</small><b>Open example →</b></a>
<a href="/playground/demo/contracts" target="_self"><span>Domain languages</span><strong>The type says what code can do</strong><small>Drop a capability from the signature and watch the typechecker reject it.</small><b>Open example →</b></a>
<a href="/playground/demo/full-pipeline" target="_self"><span>The core language</span><strong>The complete pipeline</strong><small>Read, expand, typecheck, eval, and a live JSON target for one program.</small><b>Open example →</b></a>
<a href="/clojure"><span>Lisp surfaces</span><strong>Clojure spellings, checked</strong><small><code>defn</code>, <code>if-let</code>, and <code>-&gt;</code> come from a library, and the guide shows the errors it refuses to paper over.</small><b>Read the guide →</b></a>
</div>
<a class="fh-link" href="/playground/demo" target="_self">All examples →</a>
</section>

<section class="fh-section" aria-labelledby="compare-heading">
<div class="fh-section__head">
<p class="fh-label">Alternatives</p>
<h2 id="compare-heading">Where Forma fits.</h2>
<p>Each approach covers part of this well. Forma's bet is that typing rules belong in libraries, checked by one small core.</p>
</div>
<div class="fh-table">

| | Who writes the typing rules | Checking | Output | Trade-off |
| --- | --- | --- | --- | --- |
| **Typed Clojure, Typed Racket, Coalton** | The type system's authors | Static types for Clojure, Racket, or Common Lisp code | Programs on the host runtime | A domain language gets the host's rules, not its own |
| **Turnstile** | Language authors, as Racket macros | Whatever the rules say; the rules are trusted | Racket programs | Racket only |
| **Racket `#lang`** | Language authors | Whatever you build | Programs on the Racket runtime | Hard to embed in a TypeScript or browser stack |
| **Schemas** (Malli, JSON Schema) | Schema authors | Data, at runtime | Validators | Checks values, not the programs that build them |
| **Config languages** (CUE, Pkl, Dhall, Nickel) | The language's authors | Strong, for data | JSON, YAML, and other data | No new forms, no effect or capability tracking |
| **Forma** | Prelude authors, as typed forms | Hindley–Milner inference, form checks, effect sets | Typed IR (`application/vnd.forma.ir+json`), Effect TypeScript | Pre-alpha, one Lisp surface and one generated target so far |

</div>
</section>

<section class="fh-section" aria-labelledby="embed-heading">
<div class="fh-section__head">
<p class="fh-label">Engine</p>
<h2 id="embed-heading">Built to embed.</h2>
<p>One TypeScript engine runs behind a JSON host ABI in Node, the browser, and editor tooling, and stored fixtures pin its behavior.</p>
</div>
<div class="fh-facts">
<article><h3>One package</h3><p><code>@forma-language/forma</code> contains the TypeScript engine, host, editor adapters, and language server. The engine runs in Node and in the browser.</p></article>
<article><h3>CLI and embedding</h3><p><code>forma check</code>, <code>run</code>, <code>test</code>, <code>fmt</code>, <code>repl</code>, and <code>describe</code> serve the human workflow. <code>forma mcp</code> serves agents; <code>createLanguage</code> embeds the same language services.</p></article>
<article><h3>Conformance</h3><p>Fixtures and reviewed goldens pin parsing, typing, evaluation, and IR output, and CI checks the engine against them.</p></article>
<article><h3>Repair loop</h3><p>Typed holes such as <code>?name</code> expose expected types. Diagnostics carry source spans, explanations, and repair information for editors and agents.</p></article>
</div>
<p class="fh-proof"><a href="https://worldvm.com">WorldVM's world language is a Forma prelude.</a></p>

Install from npm (Node.js 22.19 or later):

```sh
npm install @forma-language/forma effect
npx forma help
```

Or from a checkout of `main` (pnpm 10.20):

```sh
pnpm install --frozen-lockfile
pnpm exec turbo run build --filter=@forma-language/forma
node packages/forma/dist/cli.mjs help
```

To install a tarball packed from `main`, after that build:

```sh
mkdir -p .context/tarballs
pnpm --filter @forma-language/forma pack --pack-destination ../../.context/tarballs
# In your consumer project, use the actual tarball filename printed above:
npm install /absolute/path/to/forma/.context/tarballs/forma-language-forma-*.tgz effect@4.1.1
```

[Publishing](/publishing) records the release checks and publication gates.

</section>

<section class="fh-section" aria-labelledby="status-heading">
<div class="fh-section__head">
<p class="fh-label">Limits of the experiment</p>
<h2 id="status-heading">What can we rely on today?</h2>
</div>
<div class="fh-notes-grid">
<dl class="fh-notes">
<div><dt>It is pre-alpha research.</dt><dd>Packages are 0.x and change without notice. There are no stable APIs, wire formats, or host ABI yet.</dd></div>
<div><dt>Releases lag <code>main</code>.</dt><dd>npm has the last released version; to try unreleased changes, run the CLI from a checkout or install a tarball packed from <code>main</code>. See <a href="/publishing">Publishing</a> for the distribution contract and release gates.</dd></div>
<div><dt>Some browser output is stored.</dt><dd>The playground does not run ontology elaboration yet; those examples show a stored canonical IR golden that CI checks against the TypeScript engine.</dd></div>
<div><dt>One generated target.</dt><dd>Effect TypeScript and Effect Schema are generated today. Lisp emitters, starting with <code>.cljc</code>, and Go and Rust Effect hosts are proposals in <a href="https://github.com/bjacobso/forma/blob/main/docs/rfcs/0021-languages-as-libraries.md">RFC 0021</a> and the <a href="https://github.com/bjacobso/forma/blob/main/docs/rfcs/0022-effect-hosts.md">Effect hosts RFC</a>, not built.</dd></div>
<div><dt>One Lisp surface.</dt><dd>Forma's own syntax is the only surface; Clojure spellings are macros over it. The trusted kernel, elaborator API, and dialect adapters are proposals in <a href="https://github.com/bjacobso/forma/blob/main/docs/rfcs/0021-languages-as-libraries.md">RFC 0021</a> and <a href="https://github.com/bjacobso/forma/blob/main/docs/rfcs/0022-programmable-type-system.md">RFC 0022</a>.</dd></div>
</dl>

<pre class="fh-ascii fh-ascii--card" v-pre aria-label="Working today: lossless reader and formatter, macros, Hindley–Milner and effect inference, refined contracts, canonical IR with contract identities, literate Markdown, file modules and offline packages, Effect TypeScript and Schema generation, the browser playground and language server, and conformance goldens. Not yet: a stable host ABI, a trusted kernel and elaborator API, Lisp dialect adapters, emitters for Clojure, Racket, Scheme, and Common Lisp, Go and Rust Effect hosts, and effect-polymorphic signatures.">working today
<span class="tone-ok">✓</span> reader · formatter · macros
<span class="tone-ok">✓</span> HM inference · effect inference
<span class="tone-ok">✓</span> refined contracts · literate .forma.md
<span class="tone-ok">✓</span> canonical IR · contract identity
<span class="tone-ok">✓</span> file modules · offline packages
<span class="tone-ok">✓</span> Effect TypeScript + Schema
<span class="tone-ok">✓</span> playground · language server
<span class="tone-ok">✓</span> conformance goldens
<span class="tone-ok">✓</span> human CLI · MCP · createLanguage
<span class="tone-ok">✓</span> typed holes · repair diagnostics

not yet
<span class="tone-muted">○</span> stable host ABI
<span class="tone-muted">○</span> trusted kernel · elaborators
<span class="tone-muted">○</span> Lisp dialect adapters
<span class="tone-muted">○</span> Clojure / Racket / Scheme / CL emitters
<span class="tone-muted">○</span> Go / Rust Effect hosts
<span class="tone-muted">○</span> effect-polymorphic signatures</pre>

</div>
<div class="fh-columns">
<div class="fh-list fh-list--yes">
<h3>A good fit</h3>
<ul>
<li>Your schemas, endpoints, workflows, or policies are spread across files that drift.</li>
<li>You're building a domain language and want its rules checked at compile time, with real diagnostics and inspectable passes, instead of a hand-rolled parser and checker.</li>
<li>Reviewers need to see what authored code can fail with and what it can touch.</li>
<li>Agents write more of your domain code than people read, and you'd rather review a checked contract than every generated line.</li>
</ul>
</div>
<div class="fh-list fh-list--no">
<h3>Not a fit yet</h3>
<ul>
<li>General application programming. Forma isn't trying to replace Clojure, OCaml, or TypeScript.</li>
<li>Typechecking an existing Clojure, Racket, or Common Lisp codebase. That is a later, proposed stage.</li>
<li>Numeric or throughput-critical code.</li>
<li>Teams that need stable APIs or wire formats today.</li>
</ul>
</div>
</div>
</section>

</div>
