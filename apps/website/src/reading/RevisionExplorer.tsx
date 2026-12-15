import { useEffect, useState } from "react";
import type { RevisionResult } from "./revision-worker";

const money = (cents: number) => "$" + (cents / 100).toFixed(2);
const short = (digest: string) => digest.split(":").at(-1)!.slice(0, 10);

export function RevisionExplorer({ changed, onSelect }: {
  changed: boolean;
  onSelect: (changed: boolean) => void;
}) {
  const [attempt, start] = useState(0);
  const [result, setResult] = useState<RevisionResult>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (!attempt) return;
    const worker = new Worker(new URL("./revision-worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = ({ data }) => {
      if (data.error) setError(data.error);
      else setResult(data.result);
      worker.terminate();
    };
    worker.onerror = () => {
      setError("Could not load the comparison worker.");
      worker.terminate();
    };
    worker.postMessage(null);
    return () => worker.terminate();
  }, [attempt]);

  const busy = attempt > 0 && !error && !result;
  return <article className="revision-explorer" aria-label="Live revision comparison">
    <header>
      <div>
        <div className="rd-eyebrow">Live comparison · In your browser</div>
        <h3 aria-live="polite">{result ? "One of three meals changes the decision" : "Where do the two rules disagree?"}</h3>
      </div>
      {!result && <button type="button" disabled={busy} onClick={() => { setError(""); start(attempt + 1); }}>
        {busy ? "Checking both revisions…" : error ? "Try again" : "Compare revisions →"}
      </button>}
    </header>
    {error && <p role="alert">{error}</p>}
    {result && <>
      <div className="revision-flow">
        {result.revisions.map((revision, i) => <button type="button" key={revision.graph}
          aria-pressed={changed === Boolean(i)} onClick={() => onSelect(Boolean(i))}>
          <span>{i ? "Candidate" : "Base"} <code>{short(revision.graph)}</code></span>
          <b>{i ? "≥" : ">"} $75</b>
          <span>{revision.required ? "Approval required" : "No approval"} at {money(result.amount)}</span>
          <small>{revision.verdict === "bounded" ? "Meal law holds in this window" : revision.verdict === "refuted" ? "Meal law violated" : revision.verdict}</small>
        </button>)}
        <div className="revision-window" aria-label="Meal amounts checked">
          {[7499, 7500, 7501].map(n => <div key={n} data-diff={n === result.amount}>
            <strong>{money(n)}</strong><small>{n === result.amount ? "Differs" : "Agrees"}</small>
          </div>)}
        </div>
      </div>
      <p>The finite solver found {money(result.amount)}. Forma replayed that meal and the two adjacent amounts. Select a revision to inspect its source and recorded proofs below.</p>
      <details>
        <summary>Trace the evidence</summary>
        <p>Both revisions use the same laws. Each graph identifies the implementation, and each obligation identifies the translated check for that revision.</p>
        <dl>{[["Shared laws", result.laws], ...result.revisions.flatMap((r, i) => [
          [i ? "Candidate graph" : "Base graph", r.graph], [i ? "Candidate obligation" : "Base obligation", r.obligation],
        ]), ["Comparison", result.comparison]].map(([name, digest]) =>
          <div key={name}><dt>{name}</dt><dd><code>{digest}</code></dd></div>)}</dl>
      </details>
    </>}
  </article>;
}
