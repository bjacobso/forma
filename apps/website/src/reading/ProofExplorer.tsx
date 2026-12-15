import { RevisionExplorer } from "./RevisionExplorer";
import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import runs from "../../../../examples/verified-expenses/evidence.json";
import "./proof-explorer.css";

const verdicts: Record<string, string> = {
  checked: "Proof checked",
  unsat: "No counterexample",
  counterexample: "Counterexample",
  unknown: "Inconclusive",
};

const witness = runs[1].evidence.find(e => e.answer.status === "counterexample")!.answer.model!.cents;

// Only the bundled, pure example runs here. Lean and Z3 run offline via verify-expenses.mjs.
function Replay({ source }: { source: string }) {
  const [result, setResult] = useState("");
  const [busy, setBusy] = useState(false);
  async function evaluateMeal() {
    setBusy(true);
    try {
      const { evaluate } = await import("@forma-language/core/engine");
      const program = source.slice(0, source.indexOf("(prove")) + "(needs-manager? " + witness + " true)";
      const run = await evaluate({ source: program, stepLimit: 10_000 });
      if (run.diagnostics.length || typeof run.value !== "boolean") throw new Error("Unexpected policy result");
      setResult(run.value ? "Manager required" : "No manager required");
    } catch {
      setResult("Could not replay this example.");
    } finally {
      setBusy(false);
    }
  }
  return <div className="proof-replay">
    <button type="button" disabled={busy} onClick={evaluateMeal}>{busy ? "Running…" : "Replay $" + (witness / 100).toFixed(2) + " meal"}</button>
    <strong aria-live="polite">{result}</strong>
  </div>;
}

export function ProofExplorer() {
  const [params, setParams] = useSearchParams();
  const changed = params.get("revision") === "changed";
  const run = runs[changed ? 1 : 0];
  const laws = run.evidence.filter(e => e.backend === "lean");
  const selected = laws.find(e => e.name === params.get("law")) ?? laws[0];
  const select = (revision: boolean, law: string) =>
    setParams({ example: "verification", revision: revision ? "changed" : "original", law });
  const lines = run.source.trimEnd().split("\n");
  const first = selected.span.startLine;
  const last = run.source.slice(0, selected.span.endOffset).split("\n").length;
  return <section className="proof" aria-label="Expense verification">
    <div className="proof-intro">
      <div>
        <div className="rd-eyebrow">Expense approvals · Recorded verification</div>
        <h2>Does a $75 meal need a manager?</h2>
        <p>{changed ? "The changed rule includes $75. That contradicts the meal limit." : "The original rule requires approval only above $75. Try changing one operator."}</p>
      </div>
      <div className="rd-examples">
        {["Original  >", "Changed  >="].map((label, i) => <button key={label} type="button" aria-pressed={changed === Boolean(i)}
          className={changed === Boolean(i) ? "active" : ""} onClick={() => select(Boolean(i), selected.name)}>{label}</button>)}
      </div>
    </div>
    <RevisionExplorer changed={changed} onSelect={value => select(value, "within-meal-limit")} />
    <div className="proof-columns">
      <article>
        <header>Policy and laws <code>policy.lisp</code></header>
        <pre aria-label="Policy source">{lines.map((line, i) =>
          <span key={i} className={i + 1 >= first && i + 1 <= last ? "selected" : line.includes("7500)") && i + 1 < laws[0].span.startLine ? "threshold" : ""}>
            <i aria-hidden="true">{i + 1}</i>{line}{"\n"}
          </span>)}</pre>
        <Replay key={run.sourceHash} source={run.source} />
      </article>
      <article>
        <header>Choose a law <small>Lines {first}–{last}</small></header>
        {laws.map(law => <button type="button" key={law.name} className="proof-law" aria-pressed={law === selected}
          onClick={() => select(changed, law.name)}>
          {law.description}
        </button>)}
        <div className="proof-results" key={selected.obligationHash}>
          {run.evidence.filter(e => e.name === selected.name).map(({ backend, answer, assumptions, translator }) =>
            <details key={backend}>
              <summary>{backend === "lean" ? "Lean" : "Z3"} <strong className={answer.status}>{verdicts[answer.status]}</strong></summary>
              <p>{answer.version} · {translator}</p>
              <p>{assumptions.join(" ")}</p>
              {answer.axioms && <p>Reported axioms · {answer.axioms.join(", ") || "none"}</p>}
              {answer.reason && <p>{answer.reason}</p>}
              <pre>{answer.artifact}</pre>
            </details>)}
          {run.evidence.filter(e => e.name === selected.name && e.answer.model).map(e =>
            <p className="proof-witness" key={e.backend}>Forma confirmed the violation at {e.answer.model!.cents.toLocaleString("en-US")} cents. Replay this input in either revision.</p>)}
          <small>Expand a result for its assumptions and generated query or theorem. Proofs cover the translated policy. Replay runs Forma locally.</small>
          <details><summary>Source and obligation hashes</summary>
            <p>{run.sourceHash}</p><p>{run.semanticsVersion} · {selected.obligationHash}</p>
          </details>
        </div>
      </article>
    </div>
  </section>;
}
