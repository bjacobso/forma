import { Link } from "react-router-dom";
import { Dfn } from "../components/Dfn";
import { ExampleList } from "../components/ExampleList";
import { LiveWorkbench } from "../components/LiveWorkbench";
import { useDocumentMeta } from "../lib/documentMeta";
import { playgroundDescription } from "../lib/siteCopy";
import { SANDBOX_TEMPLATES } from "../sandbox/templates";

export function Home() {
  useDocumentMeta({
    title: "Forma Playground",
    description: playgroundDescription,
  });

  return (
    <main className="prose-page">
      <header className="prose-intro">
        <h1>Playground</h1>
        <p>
          Run Forma's compiler, Effect TypeScript generator, content-addressed store, and semantic
          verification labs directly in your browser. Every workspace executes{" "}
          <code>@forma-language/forma</code> locally in Web Workers.
        </p>
      </header>

      <section className="playground-hub" aria-label="Interactive workspaces and labs">
        <div className="playground-hub-grid">
          <article className="playground-hub-card playground-hub-card--wide">
            <div className="playground-hub-card-head">
              <span className="badge badge-live">IDE</span>
              <h2>Multi-file Package Sandboxes</h2>
            </div>
            <p>
              Full browser workspaces with <code>forma.json</code>, inspectable prelude packages,
              live diagnostics, generated Effect TypeScript, and shareable snapshots.
            </p>
            <nav className="playground-hub-pills" aria-label="Sandbox templates">
              {SANDBOX_TEMPLATES.map((template) => (
                <Link key={template.id} to={`/sandbox/${template.id}`}>
                  {template.title}
                </Link>
              ))}
            </nav>
          </article>

          <article className="playground-hub-card">
            <div className="playground-hub-card-head">
              <span className="badge badge-live">DSL</span>
              <h2>
                <Link to="/custom">Build Your Own Language</Link>
              </h2>
            </div>
            <p>
              Author a <code>prelude.lisp</code> with typed <code>form</code> descriptors, write a
              program in <code>example.lisp</code>, inspect typed IR, and publish a shareable link.
            </p>
            <div className="playground-hub-links">
              <Link to="/custom">Open DSL studio →</Link>
              <Link to="/custom?new=1">Start blank</Link>
            </div>
          </article>

          <article className="playground-hub-card">
            <div className="playground-hub-card-head">
              <span className="badge badge-live">LABS</span>
              <h2>
                <Link to="/read?example=coverage">Behavioral Witness &amp; Proof Labs</Link>
              </h2>
            </div>
            <p>
              Find concrete inputs where two policy revisions disagree while laws stay green (the
              $75.01 receipt), explore bounded coverage, and inspect Lean/Z3 proof obligations.
            </p>
            <div className="playground-hub-links">
              <Link to="/read?example=coverage">Coverage lab →</Link>
              <Link to="/read?example=lab">Decision lab</Link>
              <Link to="/read?example=verification">Lean &amp; Z3 proofs</Link>
            </div>
          </article>

          <article className="playground-hub-card">
            <div className="playground-hub-card-head">
              <span className="badge badge-live">STORE</span>
              <h2>
                <Link to="/store">Content-Addressed Transactional Store</Link>
              </h2>
            </div>
            <p>
              Simulate concurrent agent transactions over a checkout graph: <code>DefHash</code>{" "}
              indexing, <code>EvidenceCache</code> hits, branch policy guards, CAS rebase, and live
              Effect TypeScript output.
            </p>
            <div className="playground-hub-links">
              <Link to="/store">Open store demo →</Link>
            </div>
          </article>

          <article className="playground-hub-card">
            <div className="playground-hub-card-head">
              <span className="badge badge-live">DIFF</span>
              <h2>
                <Link to="/revisions">Three-Way Semantic Policy Diff</Link>
              </h2>
            </div>
            <p>
              Edit two copies of a literate Markdown expense policy concurrently. Watch prose edits
              preserve the semantic hash while rule conflicts trace affected dependents.
            </p>
            <div className="playground-hub-links">
              <Link to="/revisions">Compare revisions →</Link>
            </div>
          </article>
        </div>
      </section>

      <section className="prose-section">
        <h2>Quick workbench</h2>
        <p>
          Edit a checked Forma program below and inspect its inferred types, diagnostics, and
          generated Effect TypeScript as you type.
        </p>
      </section>

      <LiveWorkbench />

      <section className="prose-section">
        <h2>Compiler pass explorer</h2>
        <p>
          Each example takes one program through the compiler and shows every pass—read,{" "}
          <Dfn term="macro">macro</Dfn> expansion, <Dfn term="typecheck">typecheck</Dfn>,
          evaluation, and target output.
        </p>
        <ExampleList />
      </section>

      <section className="prose-section">
        <h2>What you are looking at</h2>
        <p>
          <strong>Live</strong> examples run <code>@forma-language/forma</code> in a Web Worker, so
          edits recompile as you type. <strong>Preview</strong> examples also show a target that is
          not recomputed from your edits, and the target pane says where it comes from. The entities
          example, for instance, shows pinned <Dfn term="elaboration">elaboration</Dfn> output that
          CI checks against the engine.
        </p>
        <p>Forma is pre-alpha. APIs, syntax, and artifact formats will change.</p>
      </section>
    </main>
  );
}
