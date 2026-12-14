import { useEffect, useRef, useState } from "react";
import type { CoverageMutation, CoverageReport } from "@forma-language/prelude-symbolic";
import policy from "../../../../examples/verified-expenses/policy.lisp?raw";
import mealLaw from "../../../../examples/verified-expenses/meal-law.lisp?raw";
import "./coverage.css";

const labels = { survived: "Missed", detected: "Caught", unchanged: "No difference seen", unknown: "Inconclusive" };

function exampleEdit(m: CoverageMutation) {
  return m.edit.before === "7500" && m.edit.after === "10000";
}

export function CoverageExplorer({ initialSource = policy }: { initialSource?: string }) {
  const [source, setSource] = useState(initialSource);
  const [threshold, setThreshold] = useState("10000");
  const [report, setReport] = useState<CoverageReport>();
  const [selected, setSelected] = useState(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [previous, setPrevious] = useState<string>();
  const [proposal, setProposal] = useState<string>();
  const editor = useRef<HTMLTextAreaElement>(null);
  const pending = useRef<(() => void) | null>(null);
  useEffect(() => () => pending.current?.(), []);

  function clear() {
    pending.current?.();
    setBusy(false);
    setReport(undefined);
    setError("");
    setProposal(undefined);
  }

  function scan(text: string, keep?: number) {
    clear();
    if (threshold.trim() && !/^-?\d+$/.test(threshold.trim())) {
      setError("Enter an integer threshold or leave it blank.");
      return;
    }
    const worker = new Worker(new URL("./coverage-worker.ts", import.meta.url), { type: "module" });
    setBusy(true);
    const timeout = window.setTimeout(() => finish({ error: "The scan exceeded 15 seconds. Try a smaller policy." }), 15_000);
    function stop() {
      window.clearTimeout(timeout);
      worker.terminate();
      pending.current = null;
    }
    function finish(result: { error?: string; report?: CoverageReport }) {
      if (pending.current !== stop) return;
      stop();
      setBusy(false);
      if (!result.report) { setError(result.error || "Coverage worker failed."); return; }
      const mutations = result.report.mutations;
      const preferred = text === policy ? mutations.findIndex(exampleEdit) : -1;
      setSelected(keep ?? (preferred >= 0 ? preferred : Math.max(0, mutations.findIndex(m => m.status === "survived"))));
      setReport(result.report);
    }
    pending.current = stop;
    worker.onmessage = e => finish(e.data);
    worker.onerror = () => finish({ error: "The coverage worker could not run this program." });
    worker.postMessage({ source: text, thresholds: threshold.trim() ? [Number(threshold)] : [] });
  }

  function revise(text: string, keep?: number) {
    setPrevious(source);
    setSource(text);
    scan(text, keep);
  }

  const active = report?.mutations[selected];
  const difference = active?.difference;
  const demo = source.startsWith(policy.trimEnd()) && active && exampleEdit(active);
  const failure = report?.laws.find(l => l.violation);
  const change = active && source.slice(0, active.edit.start) + active.edit.after + source.slice(active.edit.end);
  const missed = report?.mutations.filter(m => m.status === "survived").length;
  const caught = report?.mutations.filter(m => m.status === "detected").length;

  return <section className="coverage" aria-label="Specification coverage">
    <article>
      <header><h2>Decision and laws</h2>
        <button type="button" onClick={() => { clear(); setSource(policy); setPrevious(undefined); setThreshold("10000"); }}>Reset example</button>
      </header>
      <textarea aria-label="Policy source" ref={editor} maxLength={8192} spellCheck={false} value={source}
        onChange={event => { clear(); setSource(event.target.value); setPrevious(undefined); }} />
      <div className="coverage-controls">
        <label>Extra threshold <input aria-label="Extra threshold" value={threshold} onChange={event => { clear(); setThreshold(event.target.value); }} /></label>
        <button className="primary" type="button" onClick={() => busy ? clear() : scan(source)}>{busy ? "Cancel" : "Check coverage"}</button>
      </div>
      <details><summary>Try your own policy</summary>
        Paste one Boolean decision using <code>(define name [parameters] body)</code> with one to eight <code>prove</code> laws.
        Declare each parameter by name as Bool or Int in at least one law. Use comparisons with literal limits.
        The extra threshold uses your function’s units. Leave it blank to try only nearby boundaries.
        Scans run locally and edits last until you leave this page.
      </details>
      {previous !== undefined && <button type="button" onClick={() => revise(previous)}>Restore previous source</button>}
    </article>
    <article aria-live="polite">
      {busy && <p>Running the policy and its variations locally…</p>}
      {error && <p role="alert">{error}</p>}
      {!report && !busy && !error && source !== policy && <p>Check coverage to see which changes your laws catch on sampled inputs.</p>}
      {!report && !busy && !error && source === policy && <>
        <div className="rd-eyebrow">Live experiment · Expense approval</div>
        <h2>Could the meal limit jump from $75 to $100 without breaking a law?</h2>
        <p>Check coverage to try small changes to the decision. Find a receipt where two versions disagree, then choose which answer to preserve.</p>
      </>}
      {report && <>
        <div className="rd-eyebrow">{report.samples} inputs per version · Bounded sampling</div>
        {failure ? <><h2>The current policy already fails a law</h2><p>{failure.name} failed on <code>{JSON.stringify(failure.violation)}</code>. Fix this before comparing changes.</p></>
          : <h2>{report.mutations.length ? caught + " caught · " + missed + " missed" : "No supported comparisons to change"}</h2>}
        <details><summary>Which laws applied?</summary>
          {report.laws.map(law => <p key={law.name}>{law.name} · {law.applicable ? law.applicable + " inputs" : "Premise never reached in this sample"}</p>)}
        </details>
        {active && <>
          <label>Inspect a change
            <select value={selected} onChange={e => { setSelected(Number(e.target.value)); setProposal(undefined); }}>
              {report.mutations.map((m, i) => <option key={i} value={i}>
                {labels[m.status]} · Line {source.slice(0, m.edit.start).split("\n").length} · {m.edit.before} → {m.edit.after}
              </option>)}
            </select>
          </label>
          <button type="button" onClick={() => {
            editor.current?.focus();
            editor.current?.setSelectionRange(active.edit.start, active.edit.end);
          }}>Locate in source</button>
          {difference && <div className="coverage-case">
            <strong>{demo ? "A $" + (Number(difference.input.cents) / 100).toFixed(2) + " meal" : JSON.stringify(difference.input)}</strong>
            <p>{demo ? "Manager required → No manager required" : String(difference.original) + " → " + String(difference.changed)}</p>
          </div>}
          {active.laws.filter(l => l.violation).map(l => <p key={l.name}>Caught by <code>{l.name}</code> on {JSON.stringify(l.violation)}</p>)}
          {active.reason && <p>{active.reason}</p>}
          {active.status === "survived" && difference && <>
            <p>No law failed on the sampled inputs. Should the original answer be required?</p>
            <div className="coverage-controls">
              <button type="button" onClick={() => setProposal(difference.suggestedLaw)}>Keep this case</button>
              {demo && <button type="button" onClick={() => setProposal(mealLaw)}>Require approval above $75</button>}
            </div>
          </>}
          {proposal !== undefined && <>
            <label>Review the proposed law<textarea aria-label="Proposed law" spellCheck={false} value={proposal} onChange={e => setProposal(e.target.value)} /></label>
            {report.laws.length === 8 && <p>This scan supports eight laws. Replace a law in the source to try this proposal.</p>}
            <button type="button" className="primary" disabled={!proposal.trim() || report.laws.length === 8} onClick={() => revise(source.trimEnd() + "\n\n" + proposal.trim() + "\n", selected)}>Add law and recheck</button>
            <button type="button" onClick={() => setProposal(undefined)}>Dismiss</button>
          </>}
          <button type="button" onClick={() => revise(change!)}>Try changed source</button>
        </>}
      </>}
      <small>Each scan tests selected values around integer boundaries and both Boolean values. A missed change is a question for review. Passing these samples does not prove a law.</small>
    </article>
  </section>;
}
