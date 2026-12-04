import type { PipelinePreview, PipelineTarget } from "../pipelines/types";
import type { MetaKitRunSummary, TimedPassResult } from "../engine/protocol";
import { TargetCodeView } from "./TargetCodeView";

export function TargetPane({
  preview,
  target,
  evaluation,
  generatedCode,
  metakit,
}: {
  readonly preview: PipelinePreview | undefined;
  readonly target: PipelineTarget | undefined;
  readonly evaluation: Extract<TimedPassResult, { readonly pass: "evaluate" }> | null;
  readonly generatedCode?: string | undefined;
  readonly metakit?: MetaKitRunSummary | undefined;
}) {
  if (target) {
    if (generatedCode !== undefined) {
      return (
        <div className="target-pane">
          <div className="preview-banner">
            <strong>LIVE PROJECTION</strong>
            <span>{target.notice}</span>
          </div>
          {metakit ? <MetaKitSummaryPanel summary={metakit} /> : null}
          <div className="pane-heading">
            <span>{target.targetLabel}</span>
            <code>{target.language}</code>
          </div>
          <TargetCodeView code={generatedCode} language={target.language} />
        </div>
      );
    }
    if (!evaluation || evaluation.diagnostics.some((diagnostic) => diagnostic.severity === "error")) {
      return (
        <p className="empty-state">
          {target.language === "typescript"
            ? "The target is available after checking succeeds."
            : "The target is available after evaluation succeeds."}
        </p>
      );
    }
    return (
      <div className="target-pane">
        <div className="preview-banner">
          <strong>LIVE PROJECTION</strong>
          <span>{target.notice}</span>
        </div>
        <div className="pane-heading">
          <span>{target.targetLabel}</span>
          <code>{target.language}</code>
        </div>
        <TargetCodeView code={JSON.stringify(toJsonValue(evaluation.value), null, 2)} language={target.language} />
      </div>
    );
  }
  if (!preview) return <p className="empty-state">No target configured for this pipeline.</p>;
  return (
    <div className="target-pane">
      <div className="preview-banner">
        <strong>PREVIEW</strong>
        <span>{preview.notice ?? "This target fixture is checked in; the earlier live passes ran in this tab."}</span>
      </div>
      <div className="pane-heading">
        <span>{preview.targetLabel}</span>
        <code>{preview.language}</code>
      </div>
      <TargetCodeView code={preview.output} language={preview.language} />
    </div>
  );
}

function MetaKitSummaryPanel({ summary }: { readonly summary: MetaKitRunSummary }) {
  return (
    <section className="metakit-summary" aria-label="MetaKit live verification">
      {summary.machines.length > 0 ? (
        <div className="metakit-block">
          <div className="metakit-block-head">
            <span>Bounded Invariant Check</span>
            <code>Prove.machine</code>
          </div>
          {summary.machines.map((machine) => (
            <div className="metakit-machine" key={machine.machine}>
              <div className="metakit-machine-row">
                <strong>{machine.machine}</strong>
                <span className="metakit-muted">over {machine.entity}</span>
                <span
                  className={
                    machine.verdict === "holds-in-model"
                      ? "metakit-pill metakit-pill-ok"
                      : machine.verdict === "counterexample"
                        ? "metakit-pill metakit-pill-fail"
                        : "metakit-pill metakit-pill-warn"
                  }
                >
                  {machine.verdict === "holds-in-model"
                    ? "HOLDS"
                    : machine.verdict === "counterexample"
                      ? "REFUTED"
                      : "INCONCLUSIVE"}
                </span>
              </div>
              <p className="metakit-meta">
                {machine.validStatesChecked} valid states · {machine.totalFiredTransitions} fired transitions checked
              </p>
              {machine.counterexample ? (
                <div className="metakit-counterexample" role="status">
                  <div className="metakit-ce-title">
                    Counterexample in <code>{machine.counterexample.transition}</code> — violates{" "}
                    <code>{machine.counterexample.violated}</code>
                  </div>
                  <dl className="metakit-ce-grid">
                    <dt>before</dt>
                    <dd><code>{formatRecord(machine.counterexample.before)}</code></dd>
                    <dt>input</dt>
                    <dd><code>{formatRecord(machine.counterexample.input)}</code></dd>
                    <dt>after</dt>
                    <dd><code>{formatRecord(machine.counterexample.after)}</code></dd>
                  </dl>
                </div>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}

      {summary.partialEval.length > 0 ? (
        <div className="metakit-block">
          <div className="metakit-block-head">
            <span>3-Valued Partial Evaluation</span>
            <code>Transition.can</code>
          </div>
          <ul className="metakit-eval-list">
            {summary.partialEval.map((item) => (
              <li className="metakit-eval-row" key={item.label}>
                <div className="metakit-eval-main">
                  <span className="metakit-eval-label">{item.label}</span>
                  <span
                    className={
                      item.verdict === "True"
                        ? "metakit-pill metakit-pill-ok"
                        : item.verdict === "False"
                          ? "metakit-pill metakit-pill-fail"
                          : "metakit-pill metakit-pill-warn"
                    }
                  >
                    {item.verdict}
                  </span>
                </div>
                <div className="metakit-eval-detail">
                  <code>{item.transition}</code> · state <code>{item.stateSummary}</code> · input{" "}
                  <code>{item.inputSummary}</code>
                </div>
                {item.verdict === "Unknown" ? (
                  <div className="metakit-eval-residual">
                    residual: <code>{item.residualSource}</code>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}

function formatRecord(record: Readonly<Record<string, unknown>>): string {
  return `{ ${Object.entries(record)
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
    .join(", ")} }`;
}

function toJsonValue(value: unknown): unknown {
  if (value instanceof Map) {
    return Object.fromEntries(Array.from(value, ([key, item]) => [key.replace(/^:/, ""), toJsonValue(item)]));
  }
  if (Array.isArray(value)) return value.map(toJsonValue);
  return value;
}
