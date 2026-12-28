import { Link } from "react-router-dom";
import { Dfn } from "../components/Dfn";
import { ExampleList } from "../components/ExampleList";
import { LiveWorkbench } from "../components/LiveWorkbench";
import { useDocumentMeta } from "../lib/documentMeta";
import { playgroundDescription } from "../lib/siteCopy";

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
          Forma is a programmable type system for Lisp: preludes define domain keywords, and one
          checker decides what a well-typed program means. Edit the program below and the checker
          answers as you type.
        </p>
        <p>
          New here? <Link to="/demo/entities">Start with entities</Link>,{" "}
          <Link to="/demo">browse the examples</Link>, or{" "}
          <Link to="/custom">write your own language</Link>.
        </p>
      </header>

      <LiveWorkbench />

      <section className="prose-section">
        <h2>Examples</h2>
        <p>
          Each example takes one program through the compiler and shows every pass, from source
          text to typed output.
        </p>
        <ExampleList />
      </section>

      <section className="prose-section">
        <h2>What you are looking at</h2>
        <p>
          Each example is one source program and the passes it goes through: read,{" "}
          <Dfn term="macro">macro</Dfn> expansion, <Dfn term="typecheck">typecheck</Dfn>,
          evaluation, and a target. Pick a stage to see its output, or click an expression in the
          source to see its inferred type.
        </p>
        <p>
          <strong>Live</strong> examples run <code>@forma-language/forma</code> in a Web Worker, so edits
          recompile as you type. <strong>Preview</strong> examples also show a target that is not
          recomputed from your edits, and the target pane says where it comes from. The entities
          example, for instance, shows pinned{" "}
          <Dfn term="elaboration">elaboration</Dfn> output that CI checks against the engine.
        </p>
        <p>Forma is pre-alpha. APIs, syntax, and artifact formats will change.</p>
      </section>
    </main>
  );
}
