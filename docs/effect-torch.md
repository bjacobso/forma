---
layout: home
title: Forma for Effect Torch
description: Declarative tensor and model graphs in a typed Lisp prelude targeting @effect-torch/core. Check shapes, dtypes, and canonical IR before a training run starts.
sidebar: false
aside: false
pageClass: forma-index forma-effect-torch
---

<div class="forma-home">

<header class="fh-hero" aria-labelledby="hero-title">
<div class="fh-hero__copy">
<p class="fh-eyebrow">Forma for Effect Torch · pre-alpha exploration</p>
<h1 id="hero-title">Tensor graphs you can check before a weight ever loads.</h1>
<p class="fh-lead">Most machine learning code hides tensor shapes, dtypes, and layer wiring inside imperative scripts until a forward pass crashes at runtime. <code>@forma/effect-torch</code> is an exploratory Forma prelude that expresses tensors, layers, and models as checked declarations targeting <code>@effect-torch/core</code>. The prelude, typechecker, and canonical IR run in the browser sandbox today; TypeScript emission and live Preview Portal execution are planned.</p>
<div class="fh-actions">
<a class="fh-button fh-button--primary" href="/playground/sandbox/effect-torch" target="_self">Open Effect Torch sandbox <span aria-hidden="true">→</span></a>
<a class="fh-button" href="#graph">Read the graph forms <span aria-hidden="true">↓</span></a>
<a class="fh-button" href="#limits">Read the limits first</a>
</div>
</div>
<div class="fh-hero__side">
<div class="fh-window fh-window--art">
<div class="fh-window__bar" aria-hidden="true"><span class="fh-window__dots"><i></i><i></i><i></i></span><span>mlp.lisp → IR → @effect-torch/core</span></div>

<pre class="fh-ascii" v-pre aria-label="Forma tensor, layer, and model declarations are read, projected, and checked into canonical IR today, with @effect-torch/core TypeScript generation planned."><span class="fh-ascii__code">(tensor input  :shape [64 784] :dtype :f32)
(layer  fc1    :in 784 :out 256 :act :relu)
(model  mlp    :input input :layers [fc1 fc2])</span>
   │
   │  <b>read</b> → <b>project</b> → <b>check</b> → <b>IR</b>
   ▼
<span class="fh-ascii__code">Canonical Graph IR  (checked today)
   └─→ @effect-torch/core TS  (planned)</span></pre>

</div>
<p class="fh-hero__note">Pre-alpha exploration · editable prelude in the <a href="/playground/sandbox/effect-torch" target="_self">sandbox</a></p>
</div>
</header>

<section class="fh-section" aria-labelledby="problem-heading">
<div class="fh-section__head">
<p class="fh-label"><span>00</span> The problem</p>
<h2 id="problem-heading">Shape errors should not wait for a forward pass.</h2>
<p>In Python and TypeScript ML code, tensor dimensions and dtypes are mostly comments or runtime assertions. A mismatched layer width or precision bug compiles cleanly and surfaces only after data loads. <strong>Forma treats the model graph as typed vocabulary</strong>, so the compiler can validate declarations and project a structured IR before any runtime allocates a buffer.</p>
</div>
<ol class="fh-xray" aria-label="Imperative tensor code and the Forma prelude forms that replace it">
<li class="fh-xray__root" aria-hidden="true">mlp/</li>
<li class="fh-tone-blue"><a href="#graph"><span class="fh-xray__branch" aria-hidden="true">├──</span><span class="fh-xray__file">inputs.ts</span><code>Tensor.zeros([64, 784], "f32")</code><span class="fh-xray__kind">← typed input</span><span class="fh-xray__form">tensor</span></a></li>
<li class="fh-tone-teal"><a href="#graph"><span class="fh-xray__branch" aria-hidden="true">├──</span><span class="fh-xray__file">layers.ts</span><code>Linear.make(784, 256, "relu")</code><span class="fh-xray__kind">← transform</span><span class="fh-xray__form">layer</span></a></li>
<li class="fh-tone-amber"><a href="#graph"><span class="fh-xray__branch" aria-hidden="true">└──</span><span class="fh-xray__file">model.ts</span><code>Sequential.pipe(fc1, fc2)</code><span class="fh-xray__kind">← graph</span><span class="fh-xray__form">model</span></a></li>
</ol>
</section>

<section id="graph" class="fh-spread fh-tone-blue" aria-labelledby="graph-heading">
<header class="fh-spread__head">
<span class="fh-spread__index" aria-hidden="true">01</span>
<div>
<p class="fh-spread__kicker">Graph vocabulary</p>
<h2 id="graph-heading" class="fh-spread__name"><span>(</span>tensor / layer / model<span>)</span></h2>
</div>
<span class="fh-status is-live">Sandbox · Checked prelude</span>
</header>
<div class="fh-spread__body">
<div class="fh-spread__story">
<p class="fh-spread__title">Declarations as data, checked as types.</p>
<p>None of these forms are hardcoded into the Forma compiler. The sandbox mounts <code>@forma/effect-torch</code> as an ordinary prelude package defining <code>tensor</code>, <code>layer</code>, and <code>model</code> with typed slots and canonical IR projections.</p>
<p>Every declaration is checked by Forma's Hindley–Milner typechecker: dtypes come from a closed keyword union, shapes and layer widths are typed integer slots, and model graphs resolve layer references against declared bindings. Because the prelude itself is editable in the sandbox, you can inspect or extend the descriptors directly.</p>
</div>
<div class="fh-window">
<div class="fh-window__bar"><span>src/mlp.lisp</span><span>exploratory prelude sketch</span></div>

```lisp fragment
(tensor x-in
  :shape [64 784]
  :dtype :f32)

(layer fc1
  :in 784
  :out 256
  :activation :relu)

(layer fc2
  :in 256
  :out 10
  :activation :softmax)

(model mnist-mlp
  :input x-in
  :layers [fc1 fc2])
```

</div>
</div>
</section>

<section id="status" class="fh-spread fh-tone-amber" aria-labelledby="status-heading">
<header class="fh-spread__head">
<span class="fh-spread__index" aria-hidden="true">02</span>
<div>
<p class="fh-spread__kicker">Implemented vs. planned</p>
<h2 id="status-heading" class="fh-spread__name">Checked IR today. Target runtime next.</h2>
</div>
<span class="fh-status">Exploration</span>
</header>
<div class="fh-spread__body fh-spread__body--stack">
<div class="fh-spread__story fh-spread__story--wide">
<p class="fh-spread__title">Honest scope for a pre-alpha prelude.</p>
<p>Today, <code>@forma/effect-torch</code> demonstrates how a tensor-graph DSL fits into Forma's prelude system without compiler changes. Opening the sandbox gives you live typechecking, hover types, located diagnostics, and copy-on-write editing of both <code>src/mlp.lisp</code> and the mounted prelude package.</p>
<p>What is <strong>planned</strong> rather than shipped: a dedicated TypeScript emitter targeting <code>@effect-torch/core</code>, symbolic dimension arithmetic across arbitrary layer chains and broadcasting rules, and a live Preview Portal view that renders graph topology and tensor statistics in the browser.</p>
</div>
</div>
</section>

<section class="fh-section" aria-labelledby="arch-heading">
<div class="fh-section__head">
<p class="fh-label"><span>03</span> Architecture</p>
<h2 id="arch-heading">One prelude, inspectable all the way down.</h2>
<p>The goal is a declarative graph layer that compiles cleanly onto Effect's structured resource and error model in <code>@effect-torch/core</code>.</p>
</div>
<div class="fh-facts">
<article><h3>Prelude-defined forms</h3><p><code>tensor</code>, <code>layer</code>, and <code>model</code> are declared with <code>form</code> descriptors rather than compiler primitives. Swapping or tightening a constraint is a prelude edit.</p></article>
<article><h3>Canonical Graph IR</h3><p>Passing declarations project to structured IR records with explicit shapes, dtypes, and references—ready for static analysis or downstream code generation.</p></article>
<article><h3>Copy-on-write sandbox</h3><p>Inspect the mounted <code>@forma/effect-torch</code> package in the browser, modify a form descriptor, and watch diagnostics update live against <code>src/mlp.lisp</code>.</p></article>
<article><h3>Target: @effect-torch/core</h3><p>Planned TypeScript generation will emit typed <code>@effect-torch/core</code> modules where device allocation, training steps, and tensor errors stay inside Effect.</p></article>
</div>
</section>

<section id="limits" class="fh-section" aria-labelledby="limits-heading">
<div class="fh-section__head">
<p class="fh-label"><span>04</span> Limits</p>
<h2 id="limits-heading">What you give up, and what is not built yet.</h2>
<p>This is an early exploration of ML vocabulary on a pre-alpha language. Do not expect a training framework.</p>
</div>
<div class="fh-columns">
<div class="fh-list fh-list--no">
<h3>Trade-offs</h3>
<ul>
<li><strong>Declarative graphs only.</strong> Dynamic control-flow models and arbitrary Python/JS tensor manipulation do not fit a small static graph prelude.</li>
<li><strong>Two layers to maintain.</strong> Model structure lives in Forma; kernels, optimizers, datasets, and device drivers live in <code>@effect-torch/core</code> and host TypeScript.</li>
<li><strong>Unsettled syntax.</strong> Form names, slot keywords, and IR shapes are exploratory and will change as dimension checking matures.</li>
</ul>
</div>
<div class="fh-list fh-list--no">
<h3>Missing today</h3>
<ul>
<li><strong>No TypeScript emitter yet.</strong> The sandbox checks the prelude and projects IR; it does not yet emit runnable <code>@effect-torch/core</code> code.</li>
<li><strong>No tensor runtime or autograd.</strong> Nothing in Forma executes matrix math, allocates GPU buffers, or runs backpropagation.</li>
<li><strong>No symbolic shape solver.</strong> Static checking covers declared slot types and references; full symbolic broadcasting and matrix-multiply unification are planned.</li>
<li><strong>Preview Portal is planned.</strong> The sandbox reserves a Preview Portal tab, but live graph visualization and execution are not implemented yet.</li>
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
<li>Exploring how typed Lisp preludes can express model architectures and tensor contracts.</li>
<li>Prototyping custom layer descriptors and IR shapes in the browser sandbox.</li>
<li>Studying how declarative ML graphs can pair with Effect-based runtimes like <code>@effect-torch/core</code>.</li>
</ul>
</div>
<div class="fh-list fh-list--no">
<h3>Not yet</h3>
<ul>
<li>Training, evaluating, or serving production neural networks.</li>
<li>Replacing PyTorch, JAX, or hand-written TypeScript ML pipelines today.</li>
<li>Teams that need generated <code>@effect-torch/core</code> code or symbolic shape proofs now.</li>
</ul>
</div>
</div>
</section>

<section class="fh-closing" aria-labelledby="closing-heading">
<h2 id="closing-heading">Inspect the prelude, then edit the graph.</h2>
<p>Open the Effect Torch sandbox to read the mounted <code>@forma/effect-torch</code> descriptors alongside <code>src/mlp.lisp</code> and test live diagnostics in your browser.</p>
<div class="fh-actions">
<a class="fh-button fh-button--primary" href="/playground/sandbox/effect-torch" target="_self">Open Effect Torch sandbox <span aria-hidden="true">→</span></a>
<a class="fh-button" href="/preludes">All preludes</a>
<a class="fh-button" href="/effect">Forma for Effect</a>
</div>
</section>

</div>
