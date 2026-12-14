import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { Link } from "react-router-dom";
import recordedRun from "../../../../examples/verified-ledger/fixtures/report/recorded-run.json";
import lawsSource from "../../../../examples/verified-ledger/laws.lisp?raw";
import {
  BASE_TRANSITION_SOURCE,
  REVISION_META,
  buildRevisionSource,
  replayTransferInBrowser,
  type LedgerRevisionId,
  type RawTransferFields,
  type ReplayResult,
} from "./LedgerReplay";
import "./ledger.css";

type InspectorTab = "postings" | "laws" | "source" | "assumptions";

const TABS: readonly { id: InspectorTab; label: string }[] = [
  { id: "postings", label: "Postings & host trace" },
  { id: "laws", label: "Laws L1–L5 & evidence" },
  { id: "source", label: "Source & repair patch" },
  { id: "assumptions", label: "Assumptions & limits" },
];

const REVISIONS: readonly Exclude<LedgerRevisionId, "custom">[] = [
  "base",
  "M1",
  "M2",
  "M3",
  "repaired",
];

const PRESETS: readonly { label: string; fields: RawTransferFields }[] = [
  {
    label: "First failing (1, 0, 1, false)",
    fields: { debitBefore: "1", creditBefore: "0", amount: "1", sameAccount: false },
  },
  {
    label: "Boundary reject (1000001, 0, 1, false)",
    fields: { debitBefore: "1000001", creditBefore: "0", amount: "1", sameAccount: false },
  },
  {
    label: "Same account (1, 0, 1, true)",
    fields: { debitBefore: "1", creditBefore: "0", amount: "1", sameAccount: true },
  },
  {
    label: "Upper bound (1000000, 1000000, 1000000, false)",
    fields: { debitBefore: "1000000", creditBefore: "1000000", amount: "1000000", sameAccount: false },
  },
];

const GRADE_LABELS: Record<string, string> = {
  "z3-unsat": "Z3 unsat",
  "lean-checked": "Lean checked",
  "replayed-counterexample": "Replayed counterexample",
  unknown: "Unknown / inconclusive",
};

function shortHash(hash: string): string {
  return hash.length > 18 ? `${hash.slice(0, 15)}…` : hash;
}

function formatBalances(debit: number, credit: number): string {
  return `(${debit}, ${credit})`;
}

function formatPostings(postings: readonly number[]): string {
  if (postings.length === 0) return "[] (none)";
  return `[${postings.map((d) => (d > 0 ? `+${d}` : String(d))).join(", ")}]`;
}

export function LedgerExplorer() {
  const idPrefix = useId();
  const [fields, setFields] = useState<RawTransferFields>({
    debitBefore: "1",
    creditBefore: "0",
    amount: "1",
    sameAccount: false,
  });
  const [selectedRevision, setSelectedRevision] = useState<LedgerRevisionId>("M1");
  const [scratchpad, setScratchpad] = useState<string>(BASE_TRANSITION_SOURCE);
  const [activeTab, setActiveTab] = useState<InspectorTab>("postings");
  const [lawView, setLawView] = useState<"M1" | "base">("M1");
  const [replayBusy, setReplayBusy] = useState(false);
  const [replayResults, setReplayResults] = useState<Partial<Record<LedgerRevisionId, ReplayResult>>>({});
  const [cancelledNotice, setCancelledNotice] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const tabRefs = useRef<Record<InspectorTab, HTMLButtonElement | null>>({
    postings: null,
    laws: null,
    source: null,
    assumptions: null,
  });

  const isSourceEdited = scratchpad !== BASE_TRANSITION_SOURCE;
  const repair = recordedRun.repairAttempts[0];
  const evidenceHash = recordedRun.evidenceHash;
  const z3Short = recordedRun.tools.z3.replace(/^Z3 version\s*/i, "").split(" ")[0] ?? "5.5.0";
  const leanMatch = recordedRun.tools.lean.match(/version\s+([0-9.]+)/i);
  const leanShort = leanMatch ? leanMatch[1] : "4.36.0";
  const recordedBadgeText = `Recorded native run (Z3 ${z3Short} · Lean ${leanShort})`;

  useEffect(() => {
    const controller = new AbortController();
    abortRef.current?.abort();
    abortRef.current = controller;
    setReplayBusy(true);
    setCancelledNotice(null);

    const targets: readonly { id: LedgerRevisionId; source: string }[] = [
      ...REVISIONS.map((id) => ({ id, source: buildRevisionSource(id) })),
      ...(isSourceEdited ? [{ id: "custom" as const, source: scratchpad }] : []),
    ];

    void Promise.all(
      targets.map(async ({ id, source }) => {
        const result = await replayTransferInBrowser(id, source, fields, controller.signal);
        return [id, result] as const;
      }),
    ).then((entries) => {
      if (controller.signal.aborted) return;
      const next: Partial<Record<LedgerRevisionId, ReplayResult>> = {};
      for (const [id, result] of entries) {
        next[id] = result;
      }
      setReplayResults(next);
      setReplayBusy(false);
    });

    return () => {
      controller.abort();
    };
  }, [fields, scratchpad, isSourceEdited]);

  function handleCancelReplay() {
    abortRef.current?.abort();
    setReplayBusy(false);
    setCancelledNotice("Live browser replay cancelled — result is unknown until rerun.");
    setReplayResults((prev) => ({
      ...prev,
      [selectedRevision]: {
        status: "cancelled",
        revision: selectedRevision,
        reason: "Cancelled by user; no result asserted.",
      },
    }));
  }

  function handleResetSource() {
    setScratchpad(BASE_TRANSITION_SOURCE);
    if (selectedRevision === "custom") {
      setSelectedRevision("base");
    }
  }

  function handleTabKeyDown(e: KeyboardEvent<HTMLButtonElement>, index: number) {
    let nextIndex: number | null = null;
    if (e.key === "ArrowRight") nextIndex = (index + 1) % TABS.length;
    else if (e.key === "ArrowLeft") nextIndex = (index - 1 + TABS.length) % TABS.length;
    else if (e.key === "Home") nextIndex = 0;
    else if (e.key === "End") nextIndex = TABS.length - 1;
    if (nextIndex !== null) {
      e.preventDefault();
      const nextTab = TABS[nextIndex]!.id;
      setActiveTab(nextTab);
      tabRefs.current[nextTab]?.focus();
    }
  }

  const activeResult =
    replayResults[isSourceEdited && selectedRevision === "custom" ? "custom" : selectedRevision];

  const baseResult = replayResults.base;
  const m1Result = replayResults.M1;

  const baseSumDisplay =
    baseResult?.status === "evaluated"
      ? formatBalances(baseResult.debitAfter, baseResult.creditAfter)
      : "(0, 1)";
  const m1SumDisplay =
    m1Result?.status === "evaluated"
      ? formatBalances(m1Result.debitAfter, m1Result.creditAfter)
      : "(0, 0)";

  return (
    <section className="ledger" aria-label="Verified ledger transfer explorer">
      {/* 1. Headline result first */}
      <header className="ledger-headline" aria-label="Headline defect summary">
        <div className="ledger-headline-main">
          <div className="ledger-badges">
            <span className="ledger-badge ledger-badge-defect">1-cent loss on M1</span>
            <span
              className={`ledger-badge ${isSourceEdited ? "ledger-badge-stale" : "ledger-badge-recorded"}`}
              data-testid="recorded-badge"
            >
              {recordedBadgeText}
            </span>
          </div>
          <h2>The transfer lost one cent on M1 — refuted, replayed, and repaired.</h2>
          <p className="ledger-lede">
            On the first failing input <code>(1, 0, 1, false)</code>, <strong>Base</strong> moves balances
            from <code>(1, 0)</code> to <code>(0, 1)</code>, while <strong>M1</strong> ends at{" "}
            <code>(0, 0)</code>. Across the 350-case grid, M1 changes{" "}
            <strong>{recordedRun.m1Summary.changedCount} of {recordedRun.domain.gridCases} cases</strong>,
            violates <code>L2-conservation</code> (refuted by Z3 and replayed), and the proposed repair restores{" "}
            <strong>{repair.repairedVsOriginalDiffs} diffs</strong> from the original.
          </p>
        </div>

        <dl className="ledger-kpis" aria-label="Headline metrics">
          <div className="ledger-kpi">
            <dt>First failing input</dt>
            <dd><code>{recordedRun.m1Summary.firstChangedKey}</code></dd>
          </div>
          <div className="ledger-kpi">
            <dt>Base vs M1 balances</dt>
            <dd>
              <span className="ledger-ok">(0, 1)</span>{" "}
              <span className="ledger-vs">vs</span>{" "}
              <span className="ledger-bad">(0, 0)</span>
            </dd>
          </div>
          <div className="ledger-kpi">
            <dt>Changed cases</dt>
            <dd><strong>{recordedRun.m1Summary.changedCount}</strong> / {recordedRun.domain.gridCases}</dd>
          </div>
          <div className="ledger-kpi">
            <dt>Repair diffs</dt>
            <dd><strong className="ledger-ok">{repair.repairedVsOriginalDiffs}</strong> vs original</dd>
          </div>
        </dl>
      </header>

      {/* Invalidation banner when local scratchpad differs from recorded source */}
      {isSourceEdited && (
        <div className="ledger-stale-banner" role="status" aria-live="polite" data-testid="stale-banner">
          <div>
            <strong>Stale — source edited locally (recorded native evidence invalidated)</strong>
            <p>
              Your scratchpad differs from the recorded <code>transition.lisp</code> ({shortHash(recordedRun.sources.transitionHash)}).
              Native Z3 and Lean results below no longer apply until you reset or re-run offline.
            </p>
          </div>
          <button type="button" className="ledger-btn-reset" onClick={handleResetSource}>
            Reset to recorded source
          </button>
        </div>
      )}

      {/* 2. Clear separation: Live browser replay vs Recorded native results */}
      <div className="ledger-split">
        {/* LEFT: Live browser replay */}
        <article className="ledger-card ledger-card-live" aria-label="Live browser replay">
          <header className="ledger-card-head">
            <div>
              <span className="ledger-pill ledger-pill-live">Live browser replay</span>
              <h3>Evaluate Forma transition in your browser</h3>
            </div>
            <span className="ledger-meta">Forma evaluator · in-tab only</span>
          </header>

          <p className="ledger-note">
            Runs the actual <code>transition.lisp</code> definitions locally through{" "}
            <code>@forma-language/core/engine</code>. This checks single inputs live; it is{" "}
            <strong>not</strong> a solver proof.
          </p>

          <div className="ledger-presets" role="group" aria-label="Preset transfer inputs">
            {PRESETS.map((preset) => (
              <button
                key={preset.label}
                type="button"
                className="ledger-preset"
                onClick={() => setFields(preset.fields)}
              >
                {preset.label}
              </button>
            ))}
          </div>

          <div className="ledger-form">
            <label htmlFor={`${idPrefix}-debit`}>
              <span>debitBefore (a)</span>
              <input
                id={`${idPrefix}-debit`}
                type="text"
                inputMode="numeric"
                value={fields.debitBefore}
                onChange={(e) => setFields((f) => ({ ...f, debitBefore: e.target.value }))}
              />
            </label>
            <label htmlFor={`${idPrefix}-credit`}>
              <span>creditBefore (b)</span>
              <input
                id={`${idPrefix}-credit`}
                type="text"
                inputMode="numeric"
                value={fields.creditBefore}
                onChange={(e) => setFields((f) => ({ ...f, creditBefore: e.target.value }))}
              />
            </label>
            <label htmlFor={`${idPrefix}-amount`}>
              <span>amount (n)</span>
              <input
                id={`${idPrefix}-amount`}
                type="text"
                inputMode="numeric"
                value={fields.amount}
                onChange={(e) => setFields((f) => ({ ...f, amount: e.target.value }))}
              />
            </label>
            <label className="ledger-checkbox" htmlFor={`${idPrefix}-same`}>
              <input
                id={`${idPrefix}-same`}
                type="checkbox"
                checked={fields.sameAccount}
                onChange={(e) => setFields((f) => ({ ...f, sameAccount: e.target.checked }))}
              />
              <span>sameAccount (s)</span>
            </label>
          </div>

          <div className="ledger-rev-bar" role="group" aria-label="Select revision to inspect">
            {REVISIONS.map((rev) => (
              <button
                key={rev}
                type="button"
                aria-pressed={selectedRevision === rev}
                className={selectedRevision === rev ? "active" : ""}
                onClick={() => setSelectedRevision(rev)}
              >
                {REVISION_META[rev].label}
              </button>
            ))}
            {isSourceEdited && (
              <button
                type="button"
                aria-pressed={selectedRevision === "custom"}
                className={selectedRevision === "custom" ? "active" : ""}
                onClick={() => setSelectedRevision("custom")}
              >
                Edited scratchpad
              </button>
            )}
            <button
              type="button"
              className="ledger-cancel-btn"
              onClick={handleCancelReplay}
              title="Cancel live replay and mark state unknown"
            >
              {replayBusy ? "Cancel replay" : "Cancel / mark unknown"}
            </button>
          </div>

          {cancelledNotice && (
            <p className="ledger-unknown-box" role="status" aria-live="polite">
              {cancelledNotice}
            </p>
          )}

          {/* Live detail for selected revision */}
          <div className="ledger-live-result" aria-live="polite" data-testid="live-replay-result">
            {!activeResult ? (
              <p className="ledger-muted">Evaluating transition in browser…</p>
            ) : activeResult.status === "boundary-diagnostic" ? (
              <div className="ledger-boundary-box" role="alert">
                <strong>BoundaryDiagnostic</strong>
                <p>{activeResult.reason}</p>
                <small>Postings: [] · Host calls: 0 attempted / 0 committed</small>
              </div>
            ) : activeResult.status === "cancelled" ? (
              <div className="ledger-unknown-box" role="status">
                <strong>Cancelled · Unknown</strong>
                <p>{activeResult.reason}</p>
              </div>
            ) : activeResult.status === "unknown" ? (
              <div className="ledger-unknown-box" role="alert">
                <strong>Unknown / unresolved</strong>
                <p>{activeResult.reason}</p>
              </div>
            ) : (
              <dl className="ledger-result-grid">
                <div>
                  <dt>Revision</dt>
                  <dd>
                    <code>{activeResult.revision}</code>
                  </dd>
                </div>
                <div>
                  <dt>Outcome</dt>
                  <dd>
                    <span className={`ledger-outcome ledger-outcome-${activeResult.outcome.toLowerCase()}`}>
                      {activeResult.outcome}
                    </span>
                  </dd>
                </div>
                <div>
                  <dt>Before → After</dt>
                  <dd>
                    <code>{formatBalances(activeResult.input.debitBefore, activeResult.input.creditBefore)}</code>
                    {" → "}
                    <code className={activeResult.conservationDelta !== 0 ? "ledger-bad" : ""}>
                      {formatBalances(activeResult.debitAfter, activeResult.creditAfter)}
                    </code>
                  </dd>
                </div>
                <div>
                  <dt>Ordered postings</dt>
                  <dd><code>{formatPostings(activeResult.postings)}</code></dd>
                </div>
                <div>
                  <dt>Conservation delta</dt>
                  <dd className={activeResult.conservationDelta !== 0 ? "ledger-bad" : "ledger-ok"}>
                    {activeResult.conservationDelta === 0
                      ? "0 (conserved)"
                      : `${activeResult.conservationDelta} cent (L2 violated)`}
                  </dd>
                </div>
              </dl>
            )}
          </div>

          {/* All 5 revisions at a glance */}
          <div className="ledger-table-wrap">
            <table className="ledger-table" aria-label="Live comparison across revisions">
              <thead>
                <tr>
                  <th>Revision</th>
                  <th>Outcome</th>
                  <th>After</th>
                  <th>Postings</th>
                </tr>
              </thead>
              <tbody>
                {REVISIONS.map((rev) => {
                  const res = replayResults[rev];
                  return (
                    <tr
                      key={rev}
                      className={selectedRevision === rev ? "selected" : ""}
                    >
                      <td><code>{rev}</code></td>
                      <td>
                        {!res
                          ? "…"
                          : res.status === "evaluated"
                            ? res.outcome
                            : res.status === "boundary-diagnostic"
                              ? "BoundaryDiagnostic"
                              : "Unknown"}
                      </td>
                      <td>
                        {res?.status === "evaluated" ? (
                          <code className={res.conservationDelta !== 0 ? "ledger-bad" : ""}>
                            {formatBalances(res.debitAfter, res.creditAfter)}
                          </code>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td>
                        {res?.status === "evaluated" ? <code>{formatPostings(res.postings)}</code> : "—"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <small className="ledger-footnote">
            Live comparison for current input: Base {baseSumDisplay} vs M1 {m1SumDisplay}.
          </small>
        </article>

        {/* RIGHT: Recorded native results */}
        <article
          className={`ledger-card ledger-card-recorded ${isSourceEdited ? "is-stale" : ""}`}
          aria-label="Recorded native verification results"
        >
          <header className="ledger-card-head">
            <div>
              <span className={`ledger-pill ${isSourceEdited ? "ledger-pill-stale" : "ledger-pill-recorded"}`}>
                {isSourceEdited ? "Stale · invalidated" : "Recorded native results"}
              </span>
              <h3>Offline Z3 &amp; Lean evidence</h3>
            </div>
            <span className="ledger-meta">Not a live browser proof</span>
          </header>

          <p className="ledger-note">
            Captured offline by <code>examples/verified-ledger/verify.mjs</code> using native{" "}
            <strong>Z3 {z3Short}</strong> and <strong>Lean {leanShort}</strong>. Bound to exact source
            digests; any local source edit invalidates this evidence.
          </p>

          <dl className="ledger-digest-list">
            <div>
              <dt>Evidence hash</dt>
              <dd><code data-testid="evidence-hash">{evidenceHash}</code></dd>
            </div>
            <div>
              <dt>Transition hash</dt>
              <dd><code>{shortHash(recordedRun.sources.transitionHash)}</code></dd>
            </div>
            <div>
              <dt>Laws hash</dt>
              <dd><code>{shortHash(recordedRun.sources.lawsHash)}</code></dd>
            </div>
            <div>
              <dt>Corpus digest</dt>
              <dd>
                <code>{shortHash(recordedRun.domain.corpusDigest)}</code> ({recordedRun.domain.gridCases} grid +{" "}
                {recordedRun.domain.namedCases} named)
              </dd>
            </div>
          </dl>

          <div className="ledger-summary-box">
            <h4>Recorded matrix</h4>
            <ul>
              <li>
                <strong>Baseline:</strong> {recordedRun.outcomesByInterpreter.oracle.caseCount} cases ·{" "}
                {recordedRun.outcomesByInterpreter.oracle.counts.Success} Success,{" "}
                {recordedRun.outcomesByInterpreter.oracle.counts.SameAccount} SameAccount,{" "}
                {recordedRun.outcomesByInterpreter.oracle.counts.InvalidAmount} InvalidAmount,{" "}
                {recordedRun.outcomesByInterpreter.oracle.counts.InsufficientFunds} InsufficientFunds
              </li>
              <li>
                <strong>M1 (lost cent):</strong> {recordedRun.m1Summary.changedCount} changed cases ·{" "}
                <code>L2-conservation</code> &amp; <code>L3-exact-amounts</code> refuted by Z3 and replayed; Lean reports{" "}
                <code>unknown</code>
              </li>
              <li>
                <strong>Repair winner:</strong> <code>{repair.winner}</code> from{" "}
                <code>[{repair.grammar.candidates.join(", ")}]</code> · {repair.repairedVsOriginalDiffs} diffs from
                original · unseen case passed
              </li>
              <li>
                <strong>Search control (#243):</strong> {recordedRun.searchControl.initialSamples} initial samples →{" "}
                {recordedRun.searchControl.sampledSurvivors} sampled survivor →{" "}
                {recordedRun.searchControl.survivorsAfterReplay} after Z3 replay at{" "}
                <code>x = {recordedRun.searchControl.counterexample.x}</code> ({recordedRun.searchControl.status})
              </li>
            </ul>
          </div>

          <div className="ledger-recorded-actions">
            <button
              type="button"
              onClick={() => setActiveTab("source")}
            >
              Open source scratchpad &amp; patch
            </button>
            {isSourceEdited && (
              <button type="button" className="ledger-btn-reset" onClick={handleResetSource}>
                Reset to recorded source
              </button>
            )}
          </div>
        </article>
      </div>

      {/* 3. On-demand inspection tabs (keyboard accessible) */}
      <section className="ledger-inspector" aria-label="Detailed inspection panels">
        <div className="ledger-tablist" role="tablist" aria-label="Inspection views">
          {TABS.map((tab, index) => (
            <button
              key={tab.id}
              ref={(el) => {
                tabRefs.current[tab.id] = el;
              }}
              id={`${idPrefix}-tab-${tab.id}`}
              type="button"
              role="tab"
              aria-selected={activeTab === tab.id}
              aria-controls={`${idPrefix}-panel-${tab.id}`}
              tabIndex={activeTab === tab.id ? 0 : -1}
              className={activeTab === tab.id ? "active" : ""}
              onClick={() => setActiveTab(tab.id)}
              onKeyDown={(e) => handleTabKeyDown(e, index)}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {/* Panel 1: Postings & host refusal trace */}
        <div
          id={`${idPrefix}-panel-postings`}
          role="tabpanel"
          aria-labelledby={`${idPrefix}-tab-postings`}
          hidden={activeTab !== "postings"}
          className="ledger-panel"
        >
          <h4>Effect host traces (recorded native run)</h4>
          <p className="ledger-note">
            Generated Effect TypeScript enforces one atomic post on success, zero host calls on business
            refusal, and zero committed entries on injected host refusal.
          </p>
          <div className="ledger-table-wrap">
            <table className="ledger-table">
              <thead>
                <tr>
                  <th>Case</th>
                  <th>Kind</th>
                  <th>Outcome</th>
                  <th>Host posts</th>
                  <th>Committed deltas</th>
                  <th>State unchanged</th>
                </tr>
              </thead>
              <tbody>
                {recordedRun.effectTraces.map((trace) => (
                  <tr key={trace.caseKey}>
                    <td><code>{trace.caseKey}</code></td>
                    <td>{trace.kind}</td>
                    <td><code>{trace.outcome}</code></td>
                    <td>
                      {trace.attemptedPosts} attempted / {trace.committedDeltas.length > 0 ? 1 : 0} committed
                    </td>
                    <td><code>{formatPostings(trace.committedDeltas)}</code></td>
                    <td>{trace.unchangedState ? "Yes" : "No"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <h4>Counterexample model replay parity</h4>
          <div className="ledger-table-wrap">
            <table className="ledger-table">
              <thead>
                <tr>
                  <th>Revision</th>
                  <th>Refuted law</th>
                  <th>Counterexample tuple</th>
                  <th>Evaluator parity</th>
                  <th>Effect parity</th>
                </tr>
              </thead>
              <tbody>
                {recordedRun.modelReplay.map((row) => (
                  <tr key={`${row.revisionId}-${row.lawId}`}>
                    <td><code>{row.revisionId}</code></td>
                    <td><code>{row.lawId}</code></td>
                    <td>
                      <code>
                        ({row.input.debitBefore}, {row.input.creditBefore}, {row.input.amount},{" "}
                        {String(row.input.sameAccount)})
                      </code>
                    </td>
                    <td className="ledger-ok">{row.evaluatorParity ? "Matched" : "Mismatch"}</td>
                    <td className="ledger-ok">{row.effectParity ? "Matched" : "Mismatch"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {/* Panel 2: Laws L1-L5 & evidence grades */}
        <div
          id={`${idPrefix}-panel-laws`}
          role="tabpanel"
          aria-labelledby={`${idPrefix}-tab-laws`}
          hidden={activeTab !== "laws"}
          className="ledger-panel"
        >
          <div className="ledger-panel-head">
            <div>
              <h4>Pure laws L1–L5 &amp; backend evidence grades</h4>
              <p className="ledger-note">
                Distinguishes <code>z3-unsat</code>, <code>lean-checked</code>,{" "}
                <code>replayed-counterexample</code>, and explicit <code>unknown</code> states. An inconclusive
                backend is never promoted to success.
              </p>
            </div>
            <div className="ledger-rev-bar" role="group" aria-label="Law evidence revision">
              <button
                type="button"
                aria-pressed={lawView === "M1"}
                className={lawView === "M1" ? "active" : ""}
                onClick={() => setLawView("M1")}
              >
                M1 (lost cent)
              </button>
              <button
                type="button"
                aria-pressed={lawView === "base"}
                className={lawView === "base" ? "active" : ""}
                onClick={() => setLawView("base")}
              >
                Base (original)
              </button>
            </div>
          </div>

          {lawView === "M1" ? (
            <div className="ledger-table-wrap">
              <table className="ledger-table">
                <thead>
                  <tr>
                    <th>Law</th>
                    <th>Backend</th>
                    <th>Grade</th>
                    <th>Counterexample / notes</th>
                  </tr>
                </thead>
                <tbody>
                  {recordedRun.m1Summary.evidence.map((ev, i) => (
                    <tr key={`${ev.lawId}-${ev.backend}-${i}`}>
                      <td><code>{ev.lawId}</code></td>
                      <td><code>{ev.backend}</code></td>
                      <td>
                        <span className={`ledger-grade ledger-grade-${ev.grade}`}>
                          {GRADE_LABELS[ev.grade] ?? ev.grade}
                        </span>
                      </td>
                      <td>
                        {ev.model ? (
                          <code>
                            ({ev.model.a}, {ev.model.b}, {ev.model.n}, {String(ev.model.s)})
                            {ev.revalidated ? " · revalidated" : ""}
                          </code>
                        ) : ev.grade === "unknown" ? (
                          <span className="ledger-muted">Inconclusive on failing law (not promoted)</span>
                        ) : (
                          "—"
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="ledger-table-wrap">
              <table className="ledger-table">
                <thead>
                  <tr>
                    <th>Law</th>
                    <th>Backend</th>
                    <th>Grade</th>
                    <th>Runtime hits</th>
                    <th>Obligation hash</th>
                  </tr>
                </thead>
                <tbody>
                  {recordedRun.lawEvidence.map((ev, i) => (
                    <tr key={`${ev.lawId}-${ev.backend}-${i}`}>
                      <td><code>{ev.lawId}</code></td>
                      <td><code>{ev.backend}</code></td>
                      <td>
                        <span className={`ledger-grade ledger-grade-${ev.grade}`}>
                          {GRADE_LABELS[ev.grade] ?? ev.grade}
                        </span>
                      </td>
                      <td>{ev.runtimeHits}</td>
                      <td><code>{shortHash(ev.obligationHash)}</code></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Panel 3: Source viewer, interactive scratchpad & proposed repair patch */}
        <div
          id={`${idPrefix}-panel-source`}
          role="tabpanel"
          aria-labelledby={`${idPrefix}-tab-source`}
          hidden={activeTab !== "source"}
          className="ledger-panel"
        >
          <div className="ledger-panel-head">
            <div>
              <h4>Interactive transition scratchpad (<code>transition.lisp</code>)</h4>
              <p className="ledger-note">
                Editing this snippet immediately invalidates the recorded native evidence and evaluates your
                edit live in the browser. Edits stay in this tab only — no automatic decisions or persisted edits.
              </p>
            </div>
            <button
              type="button"
              className="ledger-btn-reset"
              disabled={!isSourceEdited}
              onClick={handleResetSource}
            >
              Reset to recorded source
            </button>
          </div>

          <textarea
            aria-label="Transition source scratchpad"
            className="ledger-scratchpad"
            spellCheck={false}
            value={scratchpad}
            onChange={(e) => {
              setScratchpad(e.target.value);
              if (e.target.value !== BASE_TRANSITION_SOURCE) {
                setSelectedRevision("custom");
              }
            }}
          />

          <div className="ledger-diff-grid">
            <div className="ledger-diff-box">
              <h5>M1 defect &amp; proposed repair patch</h5>
              <p className="ledger-note">
                Target form: <code>{repair.patch.targetForm}</code> (line {repair.patch.span.startLine}) ·
                Grammar: <code>{repair.grammar.candidates.join(" | ")}</code>
              </p>
              <pre className="ledger-diff" aria-label="M1 repair diff">
                <span className="ledger-diff-del">- (if (transfer-allowed? a n s) (- n 1) 0)  ; M1 broken</span>
                <span className="ledger-diff-add">+ (if (transfer-allowed? a n s) n 0)        ; Proposed repair</span>
              </pre>
              <small className="ledger-footnote">
                Broken SHA: <code>{shortHash(repair.patch.brokenSourceSha256)}</code> · Repaired SHA:{" "}
                <code>{shortHash(repair.patch.repairedSourceSha256)}</code> · {repair.repairedVsOriginalDiffs}{" "}
                diffs vs original · No automatic approval applied.
              </small>
            </div>

            <details className="ledger-laws-details">
              <summary>Inspect pure laws source (<code>laws.lisp</code>)</summary>
              <pre className="ledger-code">{lawsSource}</pre>
            </details>
          </div>
        </div>

        {/* Panel 4: Unresolved assumptions & unsupported claims */}
        <div
          id={`${idPrefix}-panel-assumptions`}
          role="tabpanel"
          aria-labelledby={`${idPrefix}-tab-assumptions`}
          hidden={activeTab !== "assumptions"}
          className="ledger-panel"
        >
          <h4>Unresolved assumptions &amp; unsupported claims</h4>
          <p className="ledger-note">
            A passing proof of the pure transition establishes agreement between the translated model and
            single-step arithmetic. The following claims are <strong>outside</strong> what this evidence establishes:
          </p>
          <ul className="ledger-assumptions">
            {recordedRun.unresolvedAssumptions.map((item) => (
              <li key={item}>{item}</li>
            ))}
            <li>
              Research example only: no real money, production ledger, exchange rates, rounding, or external
              services.
            </li>
            <li>
              No automatic decision or persisted approval: human review is required before accepting any repair
              patch.
            </li>
          </ul>
        </div>
      </section>

      {/* 4. Deliberately ambiguous second experiment (independent of the transfer defect) */}
      <aside className="ledger-secondary" aria-label="Deliberately ambiguous policy experiment">
        <div>
          <span className="rd-eyebrow">Independent second experiment · Human preference boundary</span>
          <h3>Does a $75.01 meal need a manager?</h3>
          <p>
            The transfer defect above violates an explicit conservation law (<code>L2-conservation</code>) and
            has a unique mathematical repair. By contrast, an under-specified expense threshold is a human
            policy decision: sampling alone cannot settle it, and a single surviving candidate is labeled{" "}
            <strong>&ldquo;One sampled candidate&rdquo;</strong> rather than a solver proof.
          </p>
        </div>
        <Link className="ledger-secondary-link" to="/read?example=lab">
          Open $75.01 meal policy lab →
        </Link>
      </aside>
    </section>
  );
}
