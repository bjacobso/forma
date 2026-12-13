import { useEffect, useState } from "react";
import type { DecisionSearch } from "@forma-language/prelude-symbolic";
import policy from "../../../../examples/verified-expenses/policy.lisp?raw";
import { CoverageExplorer } from "./CoverageExplorer";
import "./coverage.css";

const sketch = policy.replace("(> cents 7500)", "(?decision cents)");
const outcomes = {
  ambiguous: "The candidates disagree",
  unique: "One candidate remains",
  inconsistent: "Every candidate failed a law",
  indistinguishable: "No difference on these inputs",
};

export function DecisionLab() {
  const [source, setSource] = useState(sketch);
  const [limits, setLimits] = useState("7500, 10000");
  const [history, setHistory] = useState<string[]>([]);
  const [report, setReport] = useState<DecisionSearch>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [candidate, setCandidate] = useState<string>();
  const [proposal, setProposal] = useState<string>();

  useEffect(() => {
    if (!busy) return;
    const worker = new Worker(new URL("./coverage-worker.ts", import.meta.url), { type: "module" });
    let active = true;
    function finish(result: { report?: DecisionSearch; error?: string }) {
      if (!active) return;
      active = false;
      setReport(result.report);
      setError(result.error ?? "");
      setBusy(false);
    }
    const timeout = window.setTimeout(() => finish({ error: "Search exceeded 15 seconds." }), 15000);
    worker.onmessage = e => finish(e.data);
    worker.onerror = () => finish({ error: "Search worker failed." });
    worker.postMessage({ synthesis: true, source, thresholds: limits.split(",").map(s => /^-?\d+$/.test(s.trim()) ? Number(s) : NaN) });
    return () => { active = false; window.clearTimeout(timeout); worker.terminate(); };
  }, [busy, source, limits]);

  function update(next: string, previous: string[], run = false) {
    setReport(undefined);
    setProposal(undefined);
    setError("");
    setSource(next);
    setHistory(previous);
    setBusy(run);
  }

  const question = report?.question;
  const full = report?.candidates[0]?.laws.length === 8;
  const meal = source.startsWith(sketch.trimEnd()) && question?.input["meal?"] === true;
  if (candidate) return <div>
    <button className="rd-link" type="button" onClick={() => setCandidate(undefined)}>← Return to search</button>
    <CoverageExplorer initialSource={candidate} />
  </div>;

  return <section className="coverage" aria-label="Decision synthesis">
    <article>
      <header><h2>One missing comparison</h2>
        <button type="button" onClick={() => { setLimits("7500, 10000"); update(sketch, []); }}>Reset example</button>
      </header>
      <p>Replace <code>(?decision cents)</code> with a rule. Try both “above” and “at least” for each limit, then test the results against the laws.</p>
      <textarea aria-label="Decision sketch" spellCheck={false} maxLength={8192} value={source} onChange={e => update(e.target.value, [])} />
      <div className="coverage-controls">
        <label>Limits <input aria-label="Limits" style={{width: 155}} value={limits} onChange={e => { setLimits(e.target.value); update(source, []); }} /></label>
        <button className="primary" type="button" onClick={() => update(source, history, !busy)}>{busy ? "Cancel" : "Find candidates"}</button>
      </div>
      {history.length > 0 && <button type="button" onClick={() => update(history.at(-1)!, history.slice(0, -1), true)}>Undo last answer</button>}
      <small>Use one (?decision parameter) with an Int parameter and one to four comma-separated integer limits. Edits stay in this tab until you leave.</small>
    </article>
    <article aria-live="polite">
      {error && <p role="alert">{error}</p>}
      {busy && <p>Testing comparisons locally…</p>}
      {!report && !busy && !error && <><div className="rd-eyebrow">Bounded synthesis</div>
        <h2>What can the laws decide on their own?</h2>
        <p>Find candidates to see which comparisons survive. If two disagree, choose the outcome you want to preserve for one concrete case.</p></>}
      {report && <>
        <div className="rd-eyebrow">{report.candidates.length} candidates · {report.samples} inputs each</div>
        <h2>{outcomes[report.status]}</h2>
        {question && <div className="coverage-case">
          <strong>{meal ? "Does a $" + (Number(question.input.cents) / 100).toFixed(2) + " meal need a manager?" : "Return true for " + JSON.stringify(question.input) + "?"}</strong>
          {question.choices.map(choice => <p key={String(choice.answer)}>
            <button type="button" onClick={() => setProposal(choice.law)}>{choice.answer ? "Yes" : "No"}</button>{" "}
            <code>{choice.expressions.join(" · ")}</code>
          </p>)}
        </div>}
        {proposal && <>
          <label>Proposed law for this case<textarea readOnly value={proposal} /></label>
          {full && <p>This sketch has eight laws. Replace one in the source to try this case.</p>}
          <button className="primary" disabled={full} type="button" onClick={() => update(source.trimEnd() + "\n\n" + proposal + "\n", [...history, source], true)}>Accept and rerun</button>
          <button type="button" onClick={() => setProposal(undefined)}>Dismiss</button>
        </>}
        {report.candidates.map(c => <div key={c.expression}>
          <header><code>{c.expression}</code>
            {c.status === "survived" ? <button type="button" onClick={() => setCandidate(c.source)}>Inspect coverage</button> : <span>Rejected</span>}
          </header>
          {c.laws.map(l => l.violation || !l.applicable ? <small key={l.name}>{l.name} · {l.violation ? "failed on " + JSON.stringify(l.violation) : "no applicable samples"}</small> : null)}
        </div>)}
      </>}
      <small>Results cover only the listed comparisons and sampled inputs. A single survivor can still be wrong elsewhere.</small>
    </article>
  </section>;
}
