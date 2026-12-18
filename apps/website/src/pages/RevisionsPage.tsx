import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowRight, CheckCircle2, GitBranch, GitCommitHorizontal, GitPullRequest, RotateCcw, TriangleAlert } from "lucide-react";
import { useDocumentMeta } from "../lib/documentMeta";
import { revisionMeta } from "../lib/siteCopy";
import type { Reply, Result, Sources } from "../revisions/compare";
import "../revisions/revisions.css";

const documentFor = (amount: number, note = "Cap per person, in USD.") =>
  ["# Meal expenses", note, "", "```forma", `(limit meals ${amount})`, "```"].join("\n");
const base = documentFor(75);
const examples = [
  { name: "Conflict", Desired: documentFor(100), Current: documentFor(90) },
  { name: "Prose only", Desired: documentFor(75, "Per guest, in US dollars."), Current: base },
  { name: "Your edit", Desired: documentFor(100), Current: base },
  { name: "Their edit", Desired: base, Current: documentFor(90) },
  { name: "Same change", Desired: documentFor(90), Current: documentFor(90) },
];
const columns = [
  { side: "Base", label: "Shared starting point", Icon: GitCommitHorizontal },
  { side: "Desired", label: "Your draft", Icon: GitBranch },
  { side: "Current", label: "Their copy", Icon: GitPullRequest },
] as const;

function explanation(result: Result) {
  const { Base, Desired, Current } = result;
  switch (result.status) {
    case "conflicts": return ["Conflicting edits", `You changed the limit from $${Base.amount} to $${Desired.amount}. Their copy now says $${Current.amount}. Agree on one amount before merging.`];
    case "modified": return ["Only your rule changed", `Their limit is still $${Base.amount}. Your draft proposes $${Desired.amount}.`];
    case "externallyModified": return ["Only their rule changed", `Your draft kept $${Base.amount}. Applying it blindly would undo their change to $${Current.amount}.`];
    case "converged": return ["Both edits agree", `Both copies changed the limit to $${Current.amount}. There is no outstanding difference in the rule.`];
    case "unchanged": return [Base.snapshot.sourceRevision === Desired.snapshot.sourceRevision && Base.snapshot.sourceRevision === Current.snapshot.sourceRevision
      ? "All three copies match" : "Different text, same rule", `All three copies compile to a $${Base.amount} limit. Changing prose or spacing alone leaves the semantic hash intact.`];
  }
}

export default function RevisionsPage() {
  useDocumentMeta(revisionMeta);
  const [sources, setSources] = useState<Sources>({ Base: base, Desired: examples[0].Desired, Current: examples[0].Current });
  const [reply, setReply] = useState<Reply>();
  const result = reply && "result" in reply ? reply.result : undefined;
  const [heading, detail] = result ? explanation(result) : [];
  const conflict = result?.status === "conflicts";

  function edit(change: Partial<Pick<Sources, "Desired" | "Current">>) {
    setReply(undefined);
    setSources(previous => ({ ...previous, ...change }));
  }

  useEffect(() => {
    // Cancel the old computation on edit, including a program that never finishes.
    let worker: Worker | undefined;
    let timeout: number | undefined;
    const start = window.setTimeout(() => {
      worker = new Worker(new URL("../revisions/worker.ts", import.meta.url), { type: "module" });
      function finish(message: Reply) {
        window.clearTimeout(timeout);
        worker?.terminate();
        setReply(message);
      }
      worker.onmessage = (event: MessageEvent<Reply>) => finish(event.data);
      worker.onerror = () => finish({ error: "Could not load the compiler. Reset the example to retry." });
      timeout = window.setTimeout(() => finish({ error: "The check timed out. Simplify the expression or reset the example." }), 12000);
      worker.postMessage(sources);
    }, 220);
    return () => {
      window.clearTimeout(start);
      window.clearTimeout(timeout);
      worker?.terminate();
    };
  }, [sources]);

  return <main className="revisions">
    <nav className="breadcrumbs" aria-label="Breadcrumb"><Link to="/demo">Examples</Link><span>/</span>Three-way comparison</nav>
    <h1>Who changed the meal limit?</h1>
    <p className="rev-intro">Two people started with the same $75 limit. Edit either copy of <code>policy.md</code> or try a scenario. Forma checks all three documents in your browser.</p>
    <div className="rev-tools" role="group" aria-label="Example scenarios">
      {examples.map(({ name, Desired, Current }) => <button key={name}
        aria-pressed={sources.Desired === Desired && sources.Current === Current}
        onClick={() => edit({ Desired, Current })}>{name}</button>)}
      <button className="rev-reset" onClick={() => edit({ Desired: examples[0].Desired, Current: examples[0].Current })}><RotateCcw size={15} /> Reset</button>
    </div>
    <div className="rev-grid">
      {columns.map(({ side, label, Icon }) => {
        const copy = result?.[side];
        return <section className="rev-copy" key={side} aria-label={side}>
          <div className="rev-title">
            <div><h2><Icon size={18} />{side}</h2><p>{label}</p></div>
            <strong data-changed={copy?.changed}>{copy ? "$" + copy.amount : "—"}</strong>
          </div>
          <textarea aria-label={side + " Markdown"} value={sources[side]} readOnly={side === "Base"} spellCheck={false}
            maxLength={2000} onChange={event => edit({ [side]: event.target.value })} />
          <div className="rev-hashes">
            {(["sourceRevision", "semanticRevision"] as const).map(key => {
              const value = copy?.snapshot[key];
              return <div key={key} data-changed={result && value !== result.Base.snapshot[key]}>
                {key === "sourceRevision" ? "Source" : "Semantic"}
                <code title={value}>{value?.slice(0, 10) ?? "—"}</code>
              </div>;
            })}
          </div>
        </section>;
      })}
    </div>
    <div className="rev-result" aria-live="polite" data-conflict={conflict}>
      {result ? <>
        {conflict ? <TriangleAlert /> : <CheckCircle2 />}
        <div><h2>{heading}</h2><p>{detail}</p>
          {result.diff.affected.includes("dinner") && <p className="rev-impact">
            <code>meals</code><ArrowRight size={16} /><code>dinner</code> The dinner claim references this limit.
          </p>}
        </div>
        {conflict && <button onClick={() => edit({ Desired: sources.Current })}>Copy current into draft</button>}
      </> : <p>{reply && "error" in reply ? reply.error : "Checking the three documents…"}</p>}
    </div>
    <section className="rev-notes">
      <div><h2>Read the hashes</h2>
        <p>Each column shows the first ten digits of two hashes. Blue marks a difference from the base. The source hash covers the documents. The semantic hash tracks checked declarations, references and assets.</p>
        <p>Try <button onClick={() => edit({ Desired: examples[1].Desired, Current: base })}>changing only the prose</button> and compare the two rows.</p>
      </div>
      <div><h2>Trace the change</h2>
        <p>Every copy includes <code>(claim dinner meals)</code> in a second file. The claim stays the same, but its dependency can change. Forma flags it for review.</p>
        {columns.map(({ side }) => result?.[side].changed && <p className="rev-location" key={side}>{side} · policy.md line {result[side].line} · <code>/amount</code> · {result.Base.amount} → {result[side].amount}</p>)}
      </div>
    </section>
    {result && <details><summary>Inspect the compareThreeWay result</summary><pre>{JSON.stringify(result.diff, null, 2)}</pre></details>}
    <a className="rev-docs" href="/language-services#compare-three-workspace-revisions">Use the workspace comparison API <ArrowRight size={17} /></a>
  </main>;
}
