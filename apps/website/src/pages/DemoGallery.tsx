import { Link } from "react-router-dom";
import { PipelineGrid } from "../components/PipelineGrid";
import { useDocumentMeta } from "../lib/documentMeta";
import { galleryDescription } from "../lib/siteCopy";

export function DemoGallery({ compact = false }: { readonly compact?: boolean }) {
  useDocumentMeta({
    title: "Forma Examples",
    description: galleryDescription,
  });

  return (
    <main className={compact ? "gallery gallery-compact" : "gallery"}>
      <nav className="breadcrumbs" aria-label="Breadcrumb"><a href="/">Home</a><span>/</span><span>Examples</span></nav>
      <div className="section-heading">
        <span>Examples</span>
        {!compact ? <h1>Choose a program to inspect.</h1> : <h2>Choose a program to inspect.</h2>}
        <p>
          Start with a domain language, then look at the core it runs on. Live examples recompile
          in your browser as you edit; preview examples say where their pinned output comes from.
        </p>
      </div>
      <section className="store-demo-featured" aria-label="Featured interactive demo">
        <Link className="store-demo-featured-card" to="/revisions">
          <div className="store-demo-featured-top">
            <span className="badge badge-live">LIVE</span>
            <span className="store-demo-featured-eyebrow">Literate Markdown</span>
            <span className="store-demo-featured-open">Compare revisions →</span>
          </div>
          <h3>Who changed the meal limit?</h3>
          <p>Edit two copies of a policy and trace a conflict back to the line that changed.</p>
        </Link>
      </section>
      <section className="store-demo-featured" aria-label="Store demo">
        <Link className="store-demo-featured-card" to="/store">
          <div className="store-demo-featured-top">
            <span className="badge badge-live">LIVE</span>
            <span className="store-demo-featured-eyebrow">RFC 0029 · EFFECT META-IDE</span>
            <span className="store-demo-featured-open">Launch Store Demo →</span>
          </div>
          <h3>Effect Meta-IDE: Content-Addressed Transactional Store</h3>
          <p>
            Run real in-browser transactions across a content-addressed Checkout Effect program:
            observe same-interface cache hits, capability budget enforcement, requirement-edit
            separation, optimistic CAS rebase &amp; conflict recovery, and live Effect TypeScript
            compilation.
          </p>
          <div className="mini-stages">
            <code>TransactionalStore</code>
            <code>EvidenceCache</code>
            <code>BranchPolicy</code>
            <code>CAS Rebase</code>
            <code>Effect TS</code>
          </div>
        </Link>
      </section>
      <PipelineGrid />
    </main>
  );
}
