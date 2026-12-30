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
          For multi-file workspaces and semantic labs, see the{" "}
          <Link to="/">Playground hub</Link>.
        </p>
      </header>
      <section className="prose-section">
        <ExampleList />
        <section aria-labelledby="group-demos" className="example-group">
          <h3 id="group-demos">Workspaces &amp; semantic labs</h3>
          <p>Interactive environments that go beyond a single compiler pass.</p>
          <ul className="example-list">
            <li>
              <Link to="/sandbox/effect">Multi-file Effect &amp; prelude sandboxes</Link>
              <span className="badge badge-live">LIVE</span>
              <p>
                Edit multi-file workspaces with <code>forma.json</code>, inspectable prelude
                packages, live Effect TypeScript generation, and shareable snapshots.
              </p>
            </li>
            <li>
              <Link to="/custom">Build and share your own language</Link>
              <span className="badge badge-live">LIVE</span>
              <p>
                Define typed <code>form</code> descriptors in <code>prelude.lisp</code> and check
                programs written in your own vocabulary.
              </p>
            </li>
            <li>
              <Link to="/read?example=coverage">Behavioral witness &amp; proof labs</Link>
              <span className="badge badge-live">LIVE</span>
              <p>
                Mutate a business rule while its laws stay green, surface the distinguishing receipt,
                and inspect Lean/Z3 proof obligations.
              </p>
            </li>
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
