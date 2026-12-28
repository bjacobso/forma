import { Link } from "react-router-dom";
import { ExampleList } from "../components/ExampleList";
import { useDocumentMeta } from "../lib/documentMeta";
import { galleryDescription } from "../lib/siteCopy";

export function DemoGallery() {
  useDocumentMeta({
    title: "Forma Examples",
    description: galleryDescription,
  });

  return (
    <main className="prose-page">
      <header className="prose-intro">
        <h1>Examples</h1>
        <p>
          Start with a domain language, then look at the core it runs on. Live examples recompile
          in your browser as you edit; preview examples say where their pinned output comes from.
        </p>
      </header>
      <section className="prose-section">
        <ExampleList />
        <section aria-labelledby="group-demos" className="example-group">
          <h3 id="group-demos">Longer demos</h3>
          <p>Two guided walkthroughs that go beyond a single program.</p>
          <ul className="example-list">
            <li>
              <Link to="/revisions">Who changed the meal limit?</Link>
              <span className="badge badge-live">LIVE</span>
              <p>Edit two copies of a policy and trace a conflict back to the line that changed.</p>
            </li>
            <li>
              <Link to="/store">A content-addressed transactional store</Link>
              <span className="badge badge-live">LIVE</span>
              <p>
                Run in-browser transactions against a checkout program: cache hits, capability
                budgets, rebase and conflict recovery, and live Effect TypeScript compilation.
              </p>
            </li>
          </ul>
        </section>
      </section>
    </main>
  );
}
