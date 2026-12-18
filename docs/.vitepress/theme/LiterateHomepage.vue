<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import rawHomepageMarkdown from "./homepage.forma.md?raw";
import libraryExperiment from "../../snippets/home/library-experiment.json";
interface LiterateBlockInfo {
  readonly blockIndex: number;
  readonly heading: string;
  readonly code: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly lineCount: number;
}

interface LiterateRepair {
  readonly title: string;
  readonly confidence?: string | undefined;
  readonly plan: unknown;
}

interface LiterateDiagnostic {
  readonly blockIndex: number;
  readonly code: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly help?: string | undefined;
  readonly line: number;
  readonly column: number;
  readonly repairs: readonly LiterateRepair[];
}

interface LiterateSyntaxForm {
  readonly head: string;
  readonly kind: string;
  readonly preview: string;
}

interface LiterateBindingType {
  readonly name: string;
  readonly kind: string;
  readonly type: string;
}

interface LiterateDeclaration {
  readonly name: string;
  readonly formName: string;
  readonly payload: unknown;
}

interface LiterateEffectSignature {
  readonly name: string;
  readonly raw: string;
  readonly valueType: string;
  readonly errorTypes: readonly string[];
  readonly requirementTypes: readonly string[];
}

interface LiterateDocumentSnapshot {
  readonly fileId: string;
  readonly markdown: string;
  readonly blocks: readonly LiterateBlockInfo[];
  readonly syntax: {
    readonly ok: boolean;
    readonly forms: readonly LiterateSyntaxForm[];
    readonly evaluatedValue: string;
    readonly diagnostics: readonly LiterateDiagnostic[];
  };
  readonly inference: {
    readonly ok: boolean;
    readonly bindings: readonly LiterateBindingType[];
    readonly evaluatedValue: string;
    readonly diagnostics: readonly LiterateDiagnostic[];
  };
  readonly programmable: {
    readonly ok: boolean;
    readonly preludeDiagnostics: readonly LiterateDiagnostic[];
    readonly programDiagnostics: readonly LiterateDiagnostic[];
    readonly declarations: readonly LiterateDeclaration[];
  };
  readonly effects: {
    readonly ok: boolean;
    readonly signature?: LiterateEffectSignature | undefined;
    readonly code: string;
    readonly diagnostics: readonly LiterateDiagnostic[];
  };
  readonly whole: {
    readonly ok: boolean;
    readonly totalBlocks: number;
    readonly totalFormaLines: number;
    readonly totalDiagnostics: number;
    readonly allDiagnostics: readonly LiterateDiagnostic[];
    readonly declarations: readonly LiterateDeclaration[];
    readonly bindingCount: number;
    readonly effectExportCount: number;
    readonly durationMs: number;
  };
}

type EffectRunResult =
  | { readonly exit: "success"; readonly value: unknown; readonly logs: readonly string[] }
  | { readonly exit: "failure"; readonly errors: readonly unknown[]; readonly defects: readonly string[]; readonly logs: readonly string[] }
  | { readonly exit: "timeout" | "crash"; readonly defects: readonly string[]; readonly logs: readonly string[] };

interface LiterateEngine {
  analyzeLiterateDocument: (markdown: string, fileId?: string) => Promise<LiterateDocumentSnapshot>;
  spliceLiterateBlock: (markdown: string, blockIndex: number, code: string) => Promise<string>;
  spliceLiterateBlocks: (
    markdown: string,
    updates: readonly { readonly blockIndex: number; readonly code: string }[],
  ) => Promise<string>;
  applyLiterateBlockRepair: (
    markdown: string,
    blockIndex: number,
    repair: unknown,
  ) => Promise<{ readonly ok: boolean; readonly markdown: string }>;
  runLiterateEffect: (markdown: string, cleared?: boolean, worker?: string) => Promise<EffectRunResult>;
}

/** Lightweight SSR-safe fence extractor so initial HTML renders all 5 real blocks before JS hydrates. */
function extractInitialBlocks(md: string): readonly LiterateBlockInfo[] {
  const lines = md.split("\n");
  const blocks: LiterateBlockInfo[] = [];
  let heading = "Forma";
  let i = 0;
  if (lines[0]?.trim() === "---") {
    for (let j = 1; j < lines.length; j++) {
      if (lines[j]?.trim() === "---") {
        i = j + 1;
        break;
      }
    }
  }
  while (i < lines.length) {
    const line = lines[i]!;
    const h = /^#{1,6}\s+(.+)$/.exec(line);
    if (h) {
      heading = h[1]!.trim();
      i++;
      continue;
    }
    if (/^```forma\s*$/.test(line.trim())) {
      const startLine = i + 2;
      const body: string[] = [];
      let j = i + 1;
      for (; j < lines.length; j++) {
        if (/^```\s*$/.test(lines[j]!.trim())) break;
        body.push(lines[j]!);
      }
      blocks.push({
        blockIndex: blocks.length,
        heading,
        code: body.join("\n"),
        startLine,
        endLine: startLine + Math.max(0, body.length - 1),
        lineCount: body.length,
      });
      i = j + 1;
      continue;
    }
    i++;
  }
  return blocks;
}

const READER = "/playground/reader-embed.js";
const initialBlocks = extractInitialBlocks(rawHomepageMarkdown);

const PERMISSIVE_PRELUDE = `;; Untyped library: any form key and any assignee string are accepted
(type RequirementIR {:kind "Requirement" :name Symbol :form String :assignee String})

(form (requirement name {:keys [form assignee]})
  "Declare one requirement without form-key or assignee constraints."
  :types {:name (Declares Requirement) :form String :assignee String}
  :ir RequirementIR
  {:kind "Requirement" :name name :form form :assignee assignee})`;

/** The library a year later: the 2026 W-4 key is gone and the 2027 edition replaces it. */
const STRICT_PRELUDE = (initialBlocks[2]?.code ?? "").replaceAll('"irs.w-4-2026"', '"irs.w-4-2027"');
const STRICT_REPAIRS_PRELUDE = initialBlocks[2]?.code ?? "";

const markdown = ref(rawHomepageMarkdown);
const blockCodes = ref<string[]>(initialBlocks.map((b) => b.code));
const snapshot = ref<LiterateDocumentSnapshot | null>(null);
const engineReady = ref(false);
const engineError = ref<string | null>(null);
const showRaw = ref(false);
const copied = ref(false);
const preludeMode = ref<"permissive" | "strict" | "strict-repairs">("strict-repairs");
const effectRun = ref<{ readonly mode: "cleared" | "blocked"; readonly result: EffectRunResult } | null>(null);
const runningEffect = ref(false);

let engine: LiterateEngine | null = null;
let analysisTimer: ReturnType<typeof setTimeout> | null = null;
let analysisSeq = 0;

const isDirty = computed(() => markdown.value !== rawHomepageMarkdown);
const blocks = computed(() => snapshot.value?.blocks ?? initialBlocks);
const rawLines = computed(() => markdown.value.split("\n"));

const statusLabel = computed(() => {
  if (engineError.value) return "Static preview";
  if (!snapshot.value) return "Loading browser compiler…";
  const errs = snapshot.value.whole.totalDiagnostics;
  if (errs === 0) {
    return `${snapshot.value.whole.totalBlocks} fences · 0 errors · ${snapshot.value.whole.durationMs}ms`;
  }
  return `${snapshot.value.whole.totalBlocks} fences · ${errs} ${errs === 1 ? "error" : "errors"}`;
});

const statusOk = computed(() => (snapshot.value ? snapshot.value.whole.ok : true));

async function runAnalysis(nextMarkdown: string) {
  if (!engine) return;
  const seq = ++analysisSeq;
  try {
    const result = await engine.analyzeLiterateDocument(nextMarkdown, "index.md");
    if (seq !== analysisSeq) return;
    snapshot.value = result;
    engineReady.value = true;
    engineError.value = null;
  } catch (err) {
    if (seq !== analysisSeq) return;
    engineError.value = err instanceof Error ? err.message : String(err);
  }
}

async function updateBlocks(
  updates: readonly { readonly blockIndex: number; readonly code: string }[],
  immediate = false,
) {
  const nextCodes = [...blockCodes.value];
  for (const u of updates) nextCodes[u.blockIndex] = u.code;
  blockCodes.value = nextCodes;

  if (!engine) return;
  try {
    const spliced = await engine.spliceLiterateBlocks(markdown.value, updates);
    markdown.value = spliced;
    if (analysisTimer) clearTimeout(analysisTimer);
    if (immediate) {
      await runAnalysis(spliced);
    } else {
      analysisTimer = setTimeout(() => void runAnalysis(spliced), 120);
    }
  } catch (err) {
    engineError.value = err instanceof Error ? err.message : String(err);
  }
}

async function updateBlock(blockIndex: number, nextCode: string, immediate = false) {
  await updateBlocks([{ blockIndex, code: nextCode }], immediate);
}

async function applyRepair(blockIndex: number, repair: LiterateRepair) {
  if (!engine) return;
  const res = await engine.applyLiterateBlockRepair(markdown.value, blockIndex, repair.plan);
  if (!res.ok) return;
  markdown.value = res.markdown;
  const result = await engine.analyzeLiterateDocument(res.markdown, "index.md");
  snapshot.value = result;
  blockCodes.value = result.blocks.map((b) => b.code);
}

async function resetDocument() {
  preludeMode.value = "strict-repairs";
  effectRun.value = null;
  markdown.value = rawHomepageMarkdown;
  blockCodes.value = initialBlocks.map((b) => b.code);
  await runAnalysis(rawHomepageMarkdown);
}

async function resetBlock(blockIndex: number) {
  const original = initialBlocks[blockIndex]?.code ?? "";
  await updateBlock(blockIndex, original, true);
}

async function resetCh3() {
  preludeMode.value = "strict-repairs";
  await updateBlocks(
    [
      { blockIndex: 2, code: initialBlocks[2]?.code ?? "" },
      { blockIndex: 3, code: initialBlocks[3]?.code ?? "" },
    ],
    true,
  );
}

async function setPreludeMode(mode: "permissive" | "strict" | "strict-repairs") {
  preludeMode.value = mode;
  if (mode === "permissive") {
    await updateBlock(2, PERMISSIVE_PRELUDE, true);
  } else if (mode === "strict") {
    await updateBlock(2, STRICT_PRELUDE, true);
  } else {
    await updateBlock(2, STRICT_REPAIRS_PRELUDE, true);
  }
}

async function mutateCh1Retries() {
  const original = initialBlocks[0]?.code ?? "";
  const next = blockCodes.value[0]?.includes("reminder-limit 3")
    ? original.replace("reminder-limit 3", "reminder-limit 5")
    : original;
  await updateBlock(0, next, true);
}

async function mutateCh2TypeError() {
  const original = initialBlocks[1]?.code ?? "";
  await updateBlock(1, original.replace('(task-status "w-1042" 1)', '(task-status "w-1042" "one")'), true);
}

async function mutateCh3EmptyOwner() {
  preludeMode.value = "strict-repairs";
  const originalProgram = initialBlocks[3]?.code ?? "";
  await updateBlocks(
    [
      { blockIndex: 2, code: STRICT_REPAIRS_PRELUDE },
      { blockIndex: 3, code: originalProgram.replace('"employee"', '""') },
    ],
    true,
  );
}

async function mutateCh4DropCapability() {
  effectRun.value = null;
  const originalEffect = initialBlocks[4]?.code ?? "";
  await updateBlock(4, originalEffect.replace("[Payroll.enroll]", "[]"), true);
}

async function executeEffect(cleared: boolean) {
  if (!engine) return;
  runningEffect.value = true;
  try {
    const result = await engine.runLiterateEffect(markdown.value, cleared, "w-1042");
    effectRun.value = { mode: cleared ? "cleared" : "blocked", result };
  } finally {
    runningEffect.value = false;
  }
}

async function copyMarkdown() {
  try {
    await navigator.clipboard.writeText(markdown.value);
    copied.value = true;
    setTimeout(() => {
      copied.value = false;
    }, 1800);
  } catch {
    copied.value = false;
  }
}

function formatJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

onMounted(async () => {
  try {
    const mod = (await import(/* @vite-ignore */ READER)) as Partial<LiterateEngine>;
    if (
      typeof mod.analyzeLiterateDocument === "function" &&
      typeof mod.spliceLiterateBlocks === "function" &&
      typeof mod.applyLiterateBlockRepair === "function" &&
      typeof mod.runLiterateEffect === "function"
    ) {
      engine = mod as LiterateEngine;
      await runAnalysis(markdown.value);
    } else {
      engineError.value = "Literate runtime exports unavailable";
    }
  } catch {
    engineError.value = "Preview mode";
  }
});
</script>

<template>
  <div class="lh-doc">
    <!-- Hero & Live Document Header Pill -->
    <header class="fh-hero fh-hero--literate" aria-labelledby="hero-title">
      <div class="fh-hero__copy">
        <p class="fh-eyebrow">Forma <span>· A typed Lisp for configuration you have to get right · Pre-alpha</span></p>
        <h1 id="hero-title">Onboarding rules are programs. Check them before they run.</h1>
        <p class="fh-lead lh-serif">
          A staffing account is configuration: which forms a placement owes, who completes each
          one, and what may happen once they are done. In Forma that vocabulary is a library you
          write, and the checker rejects a bad rule at the line its author wrote, whether the
          author was you or your agent.
        </p>
        <p class="fh-caption">
          This page is one literate Markdown file. Every <code>```forma</code> block below is
          checked in your browser as you edit it, and each chapter's declarations stay in scope
          for the next. Staffing is the example here; nothing in the compiler knows about it.
          <a href="#chapter-forms">Jump to the library experiment ↓</a>
        </p>
        <div class="fh-actions">
          <a class="fh-button fh-button--primary" href="/playground/custom">Build a domain language</a>
          <a class="fh-button" href="/playground/live/inference">Explore the Lisp typechecker</a>
        </div>
      </div>

      <!-- Literate Document Control Pill Bar -->
      <div class="lh-bar" role="region" aria-label="Literate document controls">
        <div class="lh-bar__meta">
          <span class="lh-pill lh-pill--file">index.md</span>
          <span
            class="lh-pill lh-pill--status"
            :class="{ 'is-ok': statusOk && engineReady, 'is-err': !statusOk }"
            aria-live="polite"
          >
            <span class="lh-dot" aria-hidden="true" />
            {{ statusLabel }}
          </span>
        </div>
        <div class="lh-bar__actions">
          <button
            type="button"
            class="lh-btn"
            :aria-pressed="showRaw"
            @click="showRaw = !showRaw"
          >
            {{ showRaw ? "Rendered document" : "View raw .md" }}
          </button>
          <button type="button" class="lh-btn" @click="copyMarkdown">
            {{ copied ? "Copied .md" : "Copy .md" }}
          </button>
          <button v-if="isDirty" type="button" class="lh-btn lh-btn--subtle" @click="resetDocument">
            Reset all
          </button>
        </div>
      </div>
    </header>

    <!-- Raw Literate Markdown View -->
    <section
      v-if="showRaw"
      class="lh-raw"
      role="region"
      aria-label="Raw literate Markdown source"
    >
      <div class="lh-raw__head">
        <span><code>index.md</code> (<code>homepage.forma.md</code>) · {{ rawLines.length }} lines</span>
        <span>Edits in any chapter splice losslessly into this Markdown document.</span>
      </div>
      <div class="lh-raw__body">
        <pre><code><span v-for="(line, idx) in rawLines" :key="idx" class="lh-raw__line"><span class="lh-raw__num">{{ idx + 1 }}</span><span class="lh-raw__text">{{ line || " " }}</span></span></code></pre>
      </div>
    </section>

    <!-- Rendered Progressive Literate Chapters (Tufte Editorial Margin Layout) -->
    <div v-show="!showRaw" class="lh-chapters">
      <!-- Chapter I: Syntax & Values -->
      <section id="chapter-syntax" class="lh-chapter" aria-labelledby="ch1-heading">
        <div class="lh-tufte">
          <div class="lh-main">
            <p class="fh-eyebrow">I · Values</p>
            <h2 id="ch1-heading">One account setting, evaluated as you type.</h2>
            <p class="lh-prose lh-serif">
              Start small: how many times an open onboarding task may nudge a worker, and a
              function over that number. The reader keeps every token, comment, and span, so an
              edit made by a tool lands exactly where it was aimed. Change
              <code>reminder-limit</code> and watch Chapter II update downstream.
            </p>

            <div class="lh-pane lh-pane--code">
              <div class="lh-pane__bar">
                <span><code>forma</code> · lines {{ blocks[0]?.startLine }}–{{ blocks[0]?.endLine }}</span>
                <div class="lh-pane__tools">
                  <button type="button" class="lh-chip" @click="mutateCh1Retries">
                    {{ blockCodes[0]?.includes("reminder-limit 3") ? "Set reminder-limit → 5" : "Restore reminder-limit → 3" }}
                  </button>
                  <button type="button" class="lh-chip" @click="resetBlock(0)">Reset</button>
                </div>
              </div>
              <textarea
                class="lh-editor"
                aria-label="Chapter 1 Forma source"
                spellcheck="false"
                rows="7"
                :value="blockCodes[0]"
                @input="updateBlock(0, ($event.target as HTMLTextAreaElement).value)"
              />
            </div>
          </div>

          <aside class="lh-margin" aria-label="Chapter 1 live margin note" aria-live="polite">
            <div class="lh-margin__head">
              <span>Reader &amp; Evaluator</span>
              <span class="lh-badge" :class="snapshot?.syntax.ok === false ? 'is-err' : 'is-ok'">
                {{ snapshot ? (snapshot.syntax.ok ? "Evaluated" : "Error") : "Ready" }}
              </span>
            </div>
            <div v-if="snapshot?.syntax.diagnostics.length" class="lh-diags">
              <div v-for="(d, idx) in snapshot.syntax.diagnostics" :key="idx" class="lh-diag">
                <div class="lh-diag__loc">index.md:{{ d.line }}:{{ d.column }} · {{ d.code }}</div>
                <div class="lh-diag__msg">{{ d.message }}</div>
              </div>
            </div>
            <template v-else>
              <div class="lh-kv">
                <span class="lh-kv__label"><code>left-after-first</code></span>
                <code class="lh-kv__val">{{ snapshot?.syntax.evaluatedValue || "2" }}</code>
              </div>
              <div class="lh-subhead">Parsed S-expressions</div>
              <ul class="lh-token-list">
                <li
                  v-for="(form, idx) in (snapshot?.syntax.forms ?? [
                    { head: 'define', kind: 'List', preview: '(define reminder-limit …)' },
                    { head: 'define', kind: 'List', preview: '(define reminders-left …)' },
                    { head: 'define', kind: 'List', preview: '(define left-after-first …)' },
                  ])"
                  :key="idx"
                >
                  <span class="lh-tag">{{ form.kind }}</span>
                  <code>{{ form.preview }}</code>
                </li>
              </ul>
            </template>
          </aside>
        </div>
      </section>

      <!-- Chapter II: Types & Refinements -->
      <section id="chapter-types" class="lh-chapter" aria-labelledby="ch2-heading">
        <div class="lh-tufte">
          <div class="lh-main">
            <p class="fh-eyebrow">II · Types</p>
            <h2 id="ch2-heading">Types you did not have to write.</h2>
            <p class="lh-prose lh-serif">
              Chapter I remains in scope. A worker ID has a shape and a reminder limit has a
              range, so we say so once with <code>:pattern</code>, <code>:min-length</code>,
              <code>:min</code>, and <code>:max</code>. Hindley–Milner inference works out
              <code>task-status</code> and <code>sample-status</code> without annotations. Press
              <strong>Break it</strong> to pass a string where a count belongs.
            </p>

            <div class="lh-pane lh-pane--code">
              <div class="lh-pane__bar">
                <span><code>forma</code> · lines {{ blocks[1]?.startLine }}–{{ blocks[1]?.endLine }}</span>
                <div class="lh-pane__tools">
                  <button type="button" class="lh-chip lh-chip--warn" @click="mutateCh2TypeError">
                    Break it
                  </button>
                  <button type="button" class="lh-chip" @click="resetBlock(1)">Reset</button>
                </div>
              </div>
              <textarea
                class="lh-editor"
                aria-label="Chapter 2 Forma source"
                spellcheck="false"
                rows="10"
                :value="blockCodes[1]"
                @input="updateBlock(1, ($event.target as HTMLTextAreaElement).value)"
              />
            </div>
          </div>

          <aside class="lh-margin" aria-label="Chapter 2 live margin note" aria-live="polite">
            <div class="lh-margin__head">
              <span>Type Inference</span>
              <span class="lh-badge" :class="snapshot?.inference.ok === false ? 'is-err' : 'is-ok'">
                {{ snapshot ? (snapshot.inference.ok ? "Types check" : `${snapshot.inference.diagnostics.length} error`) : "Ready" }}
              </span>
            </div>
            <div v-if="snapshot?.inference.diagnostics.length" class="lh-diags">
              <div v-for="(d, idx) in snapshot.inference.diagnostics" :key="idx" class="lh-diag">
                <div class="lh-diag__loc">index.md:{{ d.line }}:{{ d.column }} · {{ d.code }}</div>
                <div class="lh-diag__msg">{{ d.message }}</div>
                <div v-if="d.help" class="lh-diag__help">{{ d.help }}</div>
              </div>
            </div>
            <template v-else>
              <div class="lh-subhead">Inferred scope (Chapters I + II)</div>
              <dl class="lh-type-list">
                <div
                  v-for="binding in (snapshot?.inference.bindings ?? [
                    { name: 'reminder-limit', kind: 'value', type: 'Int' },
                    { name: 'left-after-first', kind: 'value', type: 'Int' },
                    { name: 'WorkerId', kind: 'type', type: 'Type' },
                    { name: 'ReminderLimit', kind: 'type', type: 'Type' },
                    { name: 'sample-status', kind: 'value', type: '{:can-remind Bool :remaining Int :worker String}' },
                  ])"
                  :key="binding.name"
                >
                  <dt><code>{{ binding.name }}</code></dt>
                  <dd><code>{{ binding.type }}</code></dd>
                </div>
              </dl>
              <div v-if="snapshot?.inference.evaluatedValue" class="lh-kv">
                <span class="lh-kv__label"><code>sample-status</code></span>
                <code class="lh-kv__val">{{ snapshot.inference.evaluatedValue }}</code>
              </div>
            </template>
          </aside>
        </div>
      </section>

      <!-- Chapter III: Hold the Program Fixed, Change the Language -->
      <section id="chapter-forms" class="lh-chapter lh-chapter--featured" aria-labelledby="ch3-heading">
        <div class="lh-tufte">
          <div class="lh-main">
            <p class="fh-eyebrow">III · Hold the Account Fixed, Change the Library</p>
            <h2 id="ch3-heading">The W-4 changes every year. Which accounts break?</h2>
            <p class="lh-prose lh-serif">
              <code>requirement</code> is not a compiler keyword. The first pane defines it: its
              slots, the form keys the library publishes, a domain check, and the repair that
              check offers. The second pane is an account that uses it.
              <strong>Prediction.</strong> Retire the 2026 W-4 in the library and the account
              gets an error at its own line, without one character of the account changing.
              Then clear an assignee and apply the repair from the margin.
            </p>

            <div class="lh-exp-bar" role="group" aria-label="Library versions">
              <button
                type="button"
                class="lh-btn"
                :aria-pressed="preludeMode === 'permissive'"
                @click="setPreludeMode('permissive')"
              >
                Untyped keys
              </button>
              <button
                type="button"
                class="lh-btn"
                :aria-pressed="preludeMode === 'strict'"
                @click="setPreludeMode('strict')"
              >
                Retire the 2026 W-4
              </button>
              <button
                type="button"
                class="lh-btn"
                :aria-pressed="preludeMode === 'strict-repairs'"
                @click="setPreludeMode('strict-repairs')"
              >
                Current library
              </button>
              <button type="button" class="lh-btn lh-btn--warn" @click="mutateCh3EmptyOwner">
                Clear an assignee
              </button>
              <button type="button" class="lh-btn lh-btn--subtle" @click="resetCh3">
                Reset
              </button>
              <a class="lh-btn lh-btn--subtle" :href="libraryExperiment.href" target="_self">
                Open this library in the playground
              </a>
            </div>

            <div class="lh-stack">
              <div class="lh-pane lh-pane--code">
                <div class="lh-pane__bar">
                  <span>Library · <code>form requirement</code> · lines {{ blocks[2]?.startLine }}–{{ blocks[2]?.endLine }}</span>
                  <span class="lh-badge" :class="snapshot?.programmable.preludeDiagnostics.length ? 'is-err' : 'is-ok'">
                    {{ snapshot?.programmable.preludeDiagnostics.length ? "Library error" : "Library checks" }}
                  </span>
                </div>
                <textarea
                  class="lh-editor"
                  aria-label="Chapter 3 library Forma source"
                  spellcheck="false"
                  rows="24"
                  :value="blockCodes[2]"
                  @input="updateBlock(2, ($event.target as HTMLTextAreaElement).value)"
                />
              </div>

              <div class="lh-pane lh-pane--code">
                <div class="lh-pane__bar">
                  <span>Account · requirements · lines {{ blocks[3]?.startLine }}–{{ blocks[3]?.endLine }}</span>
                  <span class="lh-badge" :class="snapshot?.programmable.programDiagnostics.length ? 'is-err' : 'is-ok'">
                    {{ snapshot ? (snapshot.programmable.ok ? "Account checks" : `${snapshot.programmable.programDiagnostics.length} error`) : "Ready" }}
                  </span>
                </div>
                <textarea
                  class="lh-editor"
                  aria-label="Chapter 3 account Forma source"
                  spellcheck="false"
                  rows="4"
                  :value="blockCodes[3]"
                  @input="updateBlock(3, ($event.target as HTMLTextAreaElement).value)"
                />
              </div>
            </div>
          </div>

          <aside class="lh-margin" aria-label="Chapter 3 IR and repair margin note" aria-live="polite">
            <div class="lh-margin__head">
              <span>Checked data &amp; repairs</span>
              <span class="lh-tag">RequirementIR</span>
            </div>
            <div
              v-if="snapshot?.programmable.preludeDiagnostics.length || snapshot?.programmable.programDiagnostics.length"
              class="lh-diags"
            >
              <div
                v-for="(d, idx) in [...(snapshot?.programmable.preludeDiagnostics ?? []), ...(snapshot?.programmable.programDiagnostics ?? [])]"
                :key="idx"
                class="lh-diag"
              >
                <div class="lh-diag__loc">index.md:{{ d.line }}:{{ d.column }} · {{ d.code }}</div>
                <div class="lh-diag__msg">{{ d.message }}</div>
                <div v-if="d.help" class="lh-diag__help">{{ d.help }}</div>
                <div v-if="d.repairs.length" class="lh-repairs">
                  <button
                    v-for="(rep, rIdx) in d.repairs"
                    :key="rIdx"
                    type="button"
                    class="lh-repair-btn"
                    @click="applyRepair(d.blockIndex, rep)"
                  >
                    Apply repair{{ rep.confidence ? ` · ${rep.confidence}` : "" }}: {{ rep.title }}
                  </button>
                </div>
              </div>
            </div>
            <pre v-else class="lh-json"><code>{{ formatJson((snapshot?.programmable.declarations ?? [
              { name: "tax-withholding", formName: "requirement", payload: { kind: "Requirement", name: "tax-withholding", form: "irs.w-4-2026", assignee: "employee" } },
              { name: "site-safety", formName: "requirement", payload: { kind: "Requirement", name: "site-safety", form: "client.site-safety", assignee: "employee" } },
            ]).map(d => d.payload)) }}</code></pre>
            <p class="lh-boundary">
              The output is plain data typed by <code>RequirementIR</code>. No Forma closure
              reaches your runtime: your engine interprets these records. Forma has checked the
              account; it has not assigned a task or contacted a worker.
            </p>
          </aside>
        </div>
      </section>

      <!-- Chapter IV: Effects as Data → Live Effect 4 TypeScript -->
      <section id="chapter-effects" class="lh-chapter" aria-labelledby="ch4-heading">
        <div class="lh-tufte">
          <div class="lh-main">
            <p class="fh-eyebrow">IV · Effects → Effect 4 TypeScript</p>
            <h2 id="ch4-heading">What can this automation touch?</h2>
            <p class="lh-prose lh-serif">
              Releasing a worker to payroll is the step you least want an agent to improvise. Its
              type records three things in <code>(Effect A [E] [R])</code>: the value
              <code>A</code> it returns, every failure <code>E</code> it can raise, and every
              capability <code>R</code> it uses. Drop <code>Payroll.enroll</code> from the
              signature and the checker points at the call that needs it. The contract compiles
              to Effect 4 TypeScript, with <code>WorkerId</code> from Chapter II as a
              <code>Schema</code> filter, and runs here against a mock <code>Payroll</code>
              service.
            </p>

            <dl class="fh-effect">
              <div>
                <dt>A · Value</dt>
                <dd><code>{{ snapshot?.effects.signature?.valueType ?? "WorkerId" }}</code></dd>
              </div>
              <div>
                <dt>E · Closed Errors</dt>
                <dd><code>{{ (snapshot?.effects.signature?.errorTypes ?? ["NotCleared", "PayrollUnavailable"]).join(", ") || "none" }}</code></dd>
              </div>
              <div>
                <dt>R · Capabilities</dt>
                <dd><code>{{ (snapshot?.effects.signature?.requirementTypes ?? ["Payroll.enroll"]).join(", ") || "none" }}</code></dd>
              </div>
            </dl>

            <div class="lh-pane lh-pane--code">
              <div class="lh-pane__bar">
                <span><code>forma</code> · lines {{ blocks[4]?.startLine }}–{{ blocks[4]?.endLine }}</span>
                <div class="lh-pane__tools">
                  <button
                    type="button"
                    class="lh-chip lh-chip--run"
                    :disabled="runningEffect || snapshot?.effects.ok === false"
                    @click="executeEffect(true)"
                  >
                    Run (cleared)
                  </button>
                  <button
                    type="button"
                    class="lh-chip"
                    :disabled="runningEffect || snapshot?.effects.ok === false"
                    @click="executeEffect(false)"
                  >
                    Run (blocked)
                  </button>
                  <button type="button" class="lh-chip lh-chip--warn" @click="mutateCh4DropCapability">
                    Drop [Payroll.enroll]
                  </button>
                  <button type="button" class="lh-chip" @click="resetBlock(4)">Reset</button>
                </div>
              </div>
              <textarea
                class="lh-editor"
                aria-label="Chapter 4 Effect Forma source"
                spellcheck="false"
                rows="13"
                :value="blockCodes[4]"
                @input="updateBlock(4, ($event.target as HTMLTextAreaElement).value)"
              />
            </div>
          </div>

          <aside class="lh-margin" aria-label="Chapter 4 Effect TypeScript and runtime margin note" aria-live="polite">
            <div class="lh-margin__head">
              <span>Effect 4 TypeScript</span>
              <span class="lh-badge" :class="snapshot?.effects.ok === false ? 'is-err' : 'is-ok'">
                {{ snapshot ? (snapshot.effects.ok ? "Compiled" : "Effect error") : "Ready" }}
              </span>
            </div>

            <div v-if="effectRun" class="lh-run-box" :class="effectRun.result.exit === 'success' ? 'is-ok' : 'is-err'">
              <div class="lh-run-box__head">
                <strong>Effect Runner · {{ effectRun.mode === "cleared" ? "cleared = true" : "cleared = false" }}</strong>
                <span>exit: {{ effectRun.result.exit }}</span>
              </div>
              <div v-if="effectRun.result.exit === 'success'" class="lh-run-box__body">
                <div>Value: <code>{{ JSON.stringify(effectRun.result.value) }}</code></div>
                <div v-if="effectRun.result.logs.length">Payroll.enroll: <code>{{ effectRun.result.logs.join(", ") }}</code></div>
              </div>
              <div v-else-if="effectRun.result.exit === 'failure'" class="lh-run-box__body">
                <div>Typed failure: <code>{{ JSON.stringify(effectRun.result.errors) }}</code></div>
              </div>
            </div>

            <div v-if="snapshot?.effects.diagnostics.length" class="lh-diags">
              <div v-for="(d, idx) in snapshot.effects.diagnostics" :key="idx" class="lh-diag">
                <div class="lh-diag__loc">index.md:{{ d.line }}:{{ d.column }} · {{ d.code }}</div>
                <div class="lh-diag__msg">{{ d.message }}</div>
                <div v-if="d.help" class="lh-diag__help">{{ d.help }}</div>
              </div>
            </div>
            <pre v-else class="lh-ts"><code>{{ snapshot?.effects.code || `import { Context, Effect, Schema } from "effect";

export const WorkerId = Schema.String.check(Schema.isPattern(new RegExp("^w-[0-9]+$", "u"))).check(Schema.isMinLength(3));
export const releaseToPayroll = (
  worker: WorkerId,
  cleared: boolean,
): Effect.Effect<WorkerId, NotCleared | PayrollUnavailable, Payroll> => ...` }}</code></pre>
          </aside>
        </div>
      </section>

      <!-- Chapter V: The Whole Page as One Checked Artifact -->
      <section id="chapter-whole" class="lh-chapter lh-chapter--whole" aria-labelledby="ch5-heading">
        <div class="lh-chapter__head">
          <p class="fh-eyebrow">V · The Whole Page as One Checked Artifact</p>
          <h2 id="ch5-heading">The explanation and the rules in one reviewable file.</h2>
          <p class="lh-prose lh-serif">
            A policy change usually arrives as a ticket, a document, and a diff that disagree.
            Here the prose and the fenced <code>forma</code> blocks are one source file, and an
            error anywhere in it is reported at its Markdown line. Every edit you made above
            updated the artifact below without altering a word of the surrounding prose.
          </p>
        </div>

        <div class="lh-summary-metrics">
          <div class="lh-metric">
            <strong>{{ snapshot?.whole.totalBlocks ?? blocks.length }}</strong>
            <span>Extracted <code>forma</code> fences</span>
          </div>
          <div class="lh-metric">
            <strong>{{ snapshot?.whole.totalFormaLines ?? blocks.reduce((s, b) => s + b.lineCount, 0) }}</strong>
            <span>Mapped source lines</span>
          </div>
          <div class="lh-metric">
            <strong>{{ snapshot?.whole.declarations.length ?? 2 }}</strong>
            <span>Elaborated IR records</span>
          </div>
          <div class="lh-metric">
            <strong>{{ snapshot?.whole.effectExportCount ?? 8 }}</strong>
            <span>Effect 4 TS exports</span>
          </div>
          <div class="lh-metric" :class="snapshot?.whole.ok === false ? 'is-err' : 'is-ok'">
            <strong>{{ snapshot?.whole.totalDiagnostics ?? 0 }}</strong>
            <span>Document errors</span>
          </div>
        </div>

        <details class="lh-drawer">
          <summary class="lh-drawer__summary">
            What this page compiled to — live canonical JSON IR &amp; block map
          </summary>
          <div class="lh-drawer__body">
            <div class="lh-block-map">
              <div v-for="b in blocks" :key="b.blockIndex" class="lh-block-map__row">
                <span class="lh-tag">Fence {{ b.blockIndex + 1 }}</span>
                <span class="lh-block-map__title">{{ b.heading }}</span>
                <code class="lh-block-map__lines">index.md:{{ b.startLine }}–{{ b.endLine }}</code>
              </div>
            </div>
            <pre class="lh-json"><code>{{ formatJson({
              document: "index.md",
              fences: blocks.length,
              ok: snapshot?.whole.ok ?? true,
              bindings: (snapshot?.inference.bindings ?? []).map(b => `${b.name} : ${b.type}`),
              declarations: (snapshot?.whole.declarations ?? []).map(d => d.payload),
            }) }}</code></pre>
          </div>
        </details>

        <div v-if="snapshot?.whole.allDiagnostics.length" class="lh-diags lh-diags--summary">
          <div v-for="(d, idx) in snapshot.whole.allDiagnostics" :key="idx" class="lh-diag">
            <div class="lh-diag__loc">index.md:{{ d.line }}:{{ d.column }} · {{ d.code }}</div>
            <div class="lh-diag__msg">{{ d.message }}</div>
          </div>
        </div>

        <div class="fh-actions">
          <a class="fh-button fh-button--primary" href="/playground">Open in Playground</a>
          <a class="fh-button" href="/preludes/">Browse generated preludes</a>
          <a class="fh-button" href="/language">Read the language guide</a>
          <a class="fh-button" href="/literate-markdown">How literate Markdown works</a>
        </div>
      </section>
    </div>
  </div>
</template>
