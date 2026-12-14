import { CoverageExplorer } from "./CoverageExplorer";
import { DecisionLab } from "./DecisionLab";
import { LedgerExplorer } from "./LedgerExplorer";
import { ProofExplorer } from "./ProofExplorer";
import { Link, useSearchParams } from "react-router-dom";
import { useDocumentMeta } from "../lib/documentMeta";
import { decodeSource, FormaReader } from "./FormaReader";
import { readingExamples, type ReadingExample } from "./examples";
import { isPreludeStack } from "./protocol";
import "./reading.css";

export function ReadingPage() {
  useDocumentMeta({ title: "Reading Forma", description: "Read Forma code with its types, effects, and prelude forms." });
  const [search, setSearch] = useSearchParams();
  // ?source= opens a shared or embedded snippet; ?example= one of the examples.
  const shared = search.get("source") ? decodeSource(search.get("source")!) : undefined;
  const coverage = shared === undefined && search.get("example") === "coverage";
  const lab = shared === undefined && search.get("example") === "lab";
  const ledger = shared === undefined && search.get("example") === "ledger";
  const verification = shared === undefined && search.get("example") === "verification";
  const preludes = search.get("preludes");
  const exampleId = readingExamples.some(example => example.id === search.get("example")) ? search.get("example")! : readingExamples[0]!.id;
  const example: ReadingExample = shared !== undefined
    ? { id: "shared", label: "Shared", blurb: "A snippet opened from a link.", files: [{ id: "main.lisp", source: shared }], focus: search.get("focus") ?? undefined }
    : readingExamples.find(candidate => candidate.id === exampleId)!;

  return <main className="rd-page">
    <header className="rd-top">
      <div className="rd-title">
        <span className="rd-eyebrow">Prototype · reading editor</span>
        <h1>{ledger ? "One transfer, two interpretations" : lab ? "Semantic laboratory" : coverage ? "What did the laws miss?" : "Read Forma with its types"}</h1>
        <p>{ledger ? "Inspect one balanced transfer across Forma evaluation, generated Effect TypeScript, Z3, and Lean." : lab ? "Which decision would you want the program to make?" : coverage ? "Find behavior changes that your current laws allow." : verification ? "Explore two policy revisions with Lean and Z3." : example.blurb} <Link className="rd-link" to="/read/snippets">Inline snippets and embeds →</Link></p>
      </div>
      <nav aria-label="Examples" className="rd-examples">
        {readingExamples.map(candidate => <button aria-pressed={!ledger && !lab && !coverage && !verification && candidate.id === example.id} className={!ledger && !lab && !coverage && !verification && candidate.id === example.id ? "active" : ""} key={candidate.id} onClick={() => setSearch({ example: candidate.id })} type="button">{candidate.label}</button>)}
        <button type="button" aria-pressed={verification} className={verification ? "active" : ""} onClick={() => setSearch({ example: "verification" })}>Verification</button>
        <button type="button" aria-pressed={coverage} className={coverage ? "active" : ""} onClick={() => setSearch({ example: "coverage" })}>Coverage</button>
        <button type="button" aria-pressed={lab} className={lab ? "active" : ""} onClick={() => setSearch({ example: "lab" })}>Laboratory</button>
        <button type="button" aria-pressed={ledger} className={ledger ? "active" : ""} onClick={() => setSearch({ example: "ledger" })}>Ledger</button>
      </nav>
    </header>
    {ledger ? <LedgerExplorer /> : lab ? <DecisionLab /> : coverage ? <CoverageExplorer /> : verification ? <ProofExplorer /> : <FormaReader files={example.files} focus={example.focus} preludes={shared !== undefined && isPreludeStack(preludes) ? preludes : undefined} key={shared !== undefined ? `shared:${search.get("source")}` : example.id} />}
  </main>;
}
