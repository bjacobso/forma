import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Code2,
  Database,
  FileCode2,
  GitBranch,
  GitCommitHorizontal,
  GitCompare,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Zap,
} from "lucide-react";
import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { TargetCodeView } from "../components/TargetCodeView";
import { useDocumentMeta } from "../lib/documentMeta";
import { createStoreDemoController, shortHash } from "../storeDemo/controller";
import type {
  AgentId,
  DemoScenarioMeta,
  OperationClass,
  QueryFilter,
  StoreDefinitionSummary,
  StoreDemoController,
  StoreDemoEvent,
  StoreDemoState,
} from "../storeDemo/types";

type OutputTab = "effect-ts" | "lisp" | "diff";

export function StoreDemoPage() {
  useDocumentMeta({
    title: "Effect Meta-IDE Store - Forma",
    description:
      "Interactive in-browser content-addressed transactional store for Forma Effect programs with EvidenceCache, branch policies, CAS rebase, and live Effect TypeScript output.",
  });

  const controllerRef = useRef<StoreDemoController | null>(null);
  if (controllerRef.current === null) {
    controllerRef.current = createStoreDemoController();
  }
  const controller = controllerRef.current;

  const [state, setState] = useState<StoreDemoState>(() => controller.getState());
  const [outputTab, setOutputTab] = useState<OutputTab>("effect-ts");
  const [inspectedEventId, setInspectedEventId] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);

  // Freeform edit drawer state
  const [editSource, setEditSource] = useState("");
  const [editAgent, setEditAgent] = useState<AgentId>("agent-a");
  const [editOpClass, setEditOpClass] = useState<OperationClass>("impl-edit");
  const [editApproved, setEditApproved] = useState(false);

  useEffect(() => {
    const unsubscribe = controller.subscribe((next) => {
      setState(next);
    });
    return unsubscribe;
  }, [controller]);

  // Keep inspected event pointed at latestEvent when new events arrive
  useEffect(() => {
    if (state.latestEvent) {
      setInspectedEventId(state.latestEvent.id);
    } else {
      setInspectedEventId(null);
    }
  }, [state.latestEvent?.id]);

  // Sync freeform editor source when selected definition changes
  const selectedDefAuthored = state.selectedDefinition?.authoredSource ?? "";
  useEffect(() => {
    setEditSource(selectedDefAuthored);
  }, [state.selectedQualifiedName, selectedDefAuthored]);

  const inspectedEvent = useMemo<StoreDemoEvent | null>(() => {
    if (!inspectedEventId) return state.latestEvent;
    return state.events.find((e) => e.id === inspectedEventId) ?? state.latestEvent;
  }, [inspectedEventId, state.events, state.latestEvent]);

  const policyRuleCount = useMemo(() => {
    let count = 0;
    count += state.policy.capabilityBudgets?.length ?? 0;
    count += state.policy.dependencyBoundaries?.length ?? 0;
    if (state.policy.requirementEdit) count += 1;
    if (state.policy.evidenceGates) count += 1;
    if (state.policy.evolution) count += 1;
    return count;
  }, [state.policy]);

  const hasActivePolicyBlock = Boolean(
    state.pendingRequirementEdit ||
      (state.latestEvent && !state.latestEvent.result.ok && state.latestEvent.result.reason === "policy-violation"),
  );

  const handleQueryKindChange = (kind: QueryFilter["kind"]) => {
    if (kind === "all") {
      controller.setQueryFilter({ kind: "all" });
    } else if (kind === "capability") {
      controller.setQueryFilter({
        kind: "capability",
        query: state.availableCapabilities[0] ?? "",
      });
    } else if (kind === "error") {
      controller.setQueryFilter({
        kind: "error",
        query: state.availableErrors[0] ?? "",
      });
    } else {
      const target = state.selectedQualifiedName ?? state.definitions[0]?.qualifiedName ?? "";
      controller.setQueryFilter({ kind: "dependents", target });
    }
  };

  const handleSelectDefinition = (def: StoreDefinitionSummary) => {
    controller.selectDefinition(def.qualifiedName);
    if (state.queryFilter.kind === "dependents") {
      controller.setQueryFilter({ kind: "dependents", target: def.qualifiedName });
    }
  };

  const handleCustomSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!state.selectedQualifiedName || !editSource.trim()) return;
    controller.submitCustomEdit({
      qualifiedName: state.selectedQualifiedName,
      source: editSource,
      operationClass: editOpClass,
      approvedRequirementEdit: editOpClass === "requirement-edit" ? editApproved : undefined,
      author: editAgent,
      message: `Custom ${editOpClass} on ${state.selectedQualifiedName}`,
    });
  };

  const handleReset = () => {
    controller.reset();
    setInspectedEventId(null);
    setOutputTab("effect-ts");
  };

  return (
    <main className="store-demo-page">
      {/* Compact Thesis Header */}
      <header className="store-demo-header">
        <div className="store-demo-header-copy">
          <nav className="breadcrumbs" aria-label="Breadcrumb">
            <a href="/">Home</a>
            <span>/</span>
            <Link to="/demo">Examples</Link>
            <span>/</span>
            <span>Store</span>
          </nav>
          <span className="eyebrow">RFC 0029 · LIVE IN-BROWSER STORE</span>
          <h1>Effect Meta-IDE: Content-Addressed Transactional Store</h1>
          <p>
            Every definition is hashed by canonical semantics, verified evidence is cached by{" "}
            <code>DefHash</code>, and concurrent agents commit through policy-gated CAS snapshots
            that compile live to Effect TypeScript.
          </p>
        </div>
        <div className="store-demo-header-actions">
          <button
            className="icon-button"
            onClick={handleReset}
            title="Reset store to initial Checkout snapshot"
            type="button"
          >
            <RotateCcw size={15} />
            <span>Reset</span>
          </button>
        </div>
      </header>

      {/* Live Metrics Strip */}
      <section className="store-demo-metrics" aria-label="Store metrics">
        <div className="store-demo-pill">
          <GitBranch size={13} />
          <span className="store-demo-pill-label">Branch</span>
          <code>{state.branch}</code>
          <span className="store-demo-pill-sep">@</span>
          <code className="store-demo-hash" title={state.headSnapshot}>
            {state.shortHeadSnapshot}
          </code>
        </div>
        <div className="store-demo-pill">
          <Zap size={13} />
          <span className="store-demo-pill-label">EvidenceCache</span>
          <code className="store-demo-stat-good">{state.cacheStats.hits} hits</code>
          <span className="store-demo-pill-sep">/</span>
          <code>{state.cacheStats.misses} misses</code>
          <span className="store-demo-pill-muted">({state.cacheStats.entries} cached)</span>
        </div>
        <div className="store-demo-pill">
          <Database size={13} />
          <span className="store-demo-pill-label">Definitions</span>
          <code>{state.definitions.length}</code>
        </div>
        <div
          className={`store-demo-pill ${
            hasActivePolicyBlock ? "store-demo-pill-warn" : "store-demo-pill-ok"
          }`}
        >
          {hasActivePolicyBlock ? <ShieldAlert size={13} /> : <ShieldCheck size={13} />}
          <span className="store-demo-pill-label">Policy</span>
          <code>
            {hasActivePolicyBlock
              ? "Enforced (last blocked)"
              : `${policyRuleCount} guards active`}
          </code>
        </div>
      </section>

      {/* 3-Pane Interactive Workspace */}
      <section className="store-demo-workspace">
        {/* LEFT PANE: Content-Addressed Store */}
        <div className="store-demo-pane" aria-label="Content-addressed store">
          <div className="pane-heading">
            <span>Content-Addressed Store</span>
            <code>{state.filteredDefinitions.length} / {state.definitions.length}</code>
          </div>

          <div className="store-demo-pane-body">
            {/* Snapshot Timeline */}
            <div className="store-demo-section">
              <div className="store-demo-section-title">
                <GitCommitHorizontal size={13} />
                <span>Snapshot Timeline ({state.timeline.length})</span>
              </div>
              <ol className="store-demo-timeline">
                {state.timeline.map((entry) => {
                  const isHead = entry.hash === state.headSnapshot;
                  return (
                    <li
                      className={`store-demo-timeline-item ${isHead ? "is-head" : ""}`}
                      key={entry.hash}
                    >
                      <div className="store-demo-timeline-row">
                        <code className="store-demo-hash" title={entry.hash}>
                          {entry.shortHash}
                        </code>
                        {isHead ? <span className="store-demo-tag store-demo-tag-accent">HEAD</span> : null}
                        {entry.agent ? (
                          <span className={`store-demo-agent store-demo-agent-${entry.agent}`}>
                            {formatAgent(entry.agent)}
                          </span>
                        ) : entry.parent === null ? (
                          <span className="store-demo-tag">seed</span>
                        ) : null}
                      </div>
                      <p className="store-demo-timeline-msg">{entry.message}</p>
                    </li>
                  );
                })}
              </ol>
            </div>

            {/* Semantic Query Filter */}
            <div className="store-demo-section">
              <div className="store-demo-section-title">
                <span>Semantic Query</span>
              </div>
              <div className="store-demo-filter-tabs" role="tablist" aria-label="Semantic query filter">
                {(
                  [
                    ["all", "All"],
                    ["capability", "By Capability"],
                    ["error", "By Error"],
                    ["dependents", "Dependents"],
                  ] as const
                ).map(([kind, label]) => (
                  <button
                    aria-selected={state.queryFilter.kind === kind}
                    className={
                      state.queryFilter.kind === kind
                        ? "store-demo-filter-btn is-active"
                        : "store-demo-filter-btn"
                    }
                    key={kind}
                    onClick={() => handleQueryKindChange(kind)}
                    role="tab"
                    type="button"
                  >
                    {label}
                  </button>
                ))}
              </div>

              {state.queryFilter.kind === "capability" ? (
                <div className="store-demo-filter-chips">
                  {state.availableCapabilities.length > 0 ? (
                    state.availableCapabilities.map((cap) => (
                      <button
                        className={
                          state.queryFilter.kind === "capability" && state.queryFilter.query === cap
                            ? "store-demo-chip is-selected"
                            : "store-demo-chip"
                        }
                        key={cap}
                        onClick={() => controller.setQueryFilter({ kind: "capability", query: cap })}
                        type="button"
                      >
                        {cap}
                      </button>
                    ))
                  ) : (
                    <span className="store-demo-muted-note">No capabilities in snapshot.</span>
                  )}
                </div>
              ) : null}

              {state.queryFilter.kind === "error" ? (
                <div className="store-demo-filter-chips">
                  {state.availableErrors.length > 0 ? (
                    state.availableErrors.map((err) => (
                      <button
                        className={
                          state.queryFilter.kind === "error" && state.queryFilter.query === err
                            ? "store-demo-chip is-selected"
                            : "store-demo-chip"
                        }
                        key={err}
                        onClick={() => controller.setQueryFilter({ kind: "error", query: err })}
                        type="button"
                      >
                        {err}
                      </button>
                    ))
                  ) : (
                    <span className="store-demo-muted-note">No error types in snapshot.</span>
                  )}
                </div>
              ) : null}

              {state.queryFilter.kind === "dependents" ? (
                <div className="store-demo-filter-note">
                  Dependents of{" "}
                  <code>{state.queryFilter.target || state.selectedQualifiedName || "—"}</code>
                </div>
              ) : null}
            </div>

            {/* Definition List */}
            <div className="store-demo-section">
              <div className="store-demo-section-title">
                <span>Definitions</span>
              </div>
              {state.filteredDefinitions.length === 0 ? (
                <p className="store-demo-empty">No definitions match the active query.</p>
              ) : (
                <ul className="store-demo-def-list">
                  {state.filteredDefinitions.map((def) => {
                    const selected = def.qualifiedName === state.selectedQualifiedName;
                    return (
                      <li key={def.qualifiedName}>
                        <button
                          aria-pressed={selected}
                          className={`store-demo-def-item ${selected ? "is-selected" : ""}`}
                          onClick={() => handleSelectDefinition(def)}
                          type="button"
                        >
                          <div className="store-demo-def-top">
                            <span className="store-demo-def-name">{def.qualifiedName}</span>
                            <span className="store-demo-kind">{def.kind}</span>
                          </div>
                          <div className="store-demo-def-meta">
                            <code className="store-demo-hash" title={def.hash}>
                              {def.shortHash}
                            </code>
                            <div className="store-demo-badges">
                              {def.requirements.length === 0 && def.errors.length === 0 ? (
                                <span className="store-demo-effect-badge is-pure">pure</span>
                              ) : null}
                              {def.requirements.map((req) => (
                                <span
                                  className="store-demo-effect-badge is-req"
                                  key={`r-${req}`}
                                  title={`Requires ${req}`}
                                >
                                  R:{req}
                                </span>
                              ))}
                              {def.errors.map((err) => (
                                <span
                                  className="store-demo-effect-badge is-err"
                                  key={`e-${err}`}
                                  title={`Can fail with ${err}`}
                                >
                                  E:{err}
                                </span>
                              ))}
                            </div>
                          </div>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            {/* Selected Definition Inspector */}
            {state.selectedDefinition ? (
              <div className="store-demo-section store-demo-selected-card">
                <div className="store-demo-section-title">
                  <span>Selected: {state.selectedDefinition.qualifiedName}</span>
                </div>
                {state.selectedDefinition.signature ? (
                  <code className="store-demo-signature">{state.selectedDefinition.signature}</code>
                ) : null}
                <div className="store-demo-selected-stats">
                  <span>Deps: {state.selectedDependencies.length}</span>
                  <span>Dependents: {state.selectedDependents.length}</span>
                  <span>
                    Evidence:{" "}
                    {state.selectedDefinition.evidence?.kinds.length
                      ? state.selectedDefinition.evidence.kinds.join(", ")
                      : "none"}
                  </span>
                </div>
              </div>
            ) : null}
          </div>
        </div>

        {/* CENTER PANE: Dual-Agent Transaction Simulator */}
        <div className="store-demo-pane" aria-label="Dual-agent transaction simulator">
          <div className="pane-heading">
            <span>Dual-Agent Transaction Simulator</span>
            <code>{state.events.length} tx</code>
          </div>

          <div className="store-demo-pane-body">
            {/* One-Click Scenarios */}
            <div className="store-demo-section">
              <div className="store-demo-section-title">
                <Play size={13} />
                <span>Run Real Store Scenario</span>
              </div>
              <div className="store-demo-scenarios">
                {state.scenarios.map((scenario) => (
                  <ScenarioButton
                    key={scenario.id}
                    onRun={() => controller.runScenario(scenario.id)}
                    scenario={scenario}
                  />
                ))}
              </div>
            </div>

            {/* Contextual Action Banners */}
            {state.pendingConflict ? (
              <div className="store-demo-callout is-conflict" role="alert">
                <div className="store-demo-callout-head">
                  <AlertTriangle size={15} />
                  <strong>CAS Conflict Pending ({formatAgent(state.pendingConflict.agent)})</strong>
                </div>
                <p>
                  <code>{state.pendingConflict.qualifiedName}</code> changed between{" "}
                  <code>{shortHash(state.pendingConflict.report.baseSnapshot)}</code> and{" "}
                  <code>{shortHash(state.pendingConflict.report.headSnapshot)}</code>.
                </p>
                <button
                  className="store-demo-action-btn"
                  onClick={() => controller.retryPendingConflict()}
                  type="button"
                >
                  <RefreshCw size={14} />
                  <span>Retry on New Head</span>
                </button>
              </div>
            ) : null}

            {state.pendingRequirementEdit ? (
              <div className="store-demo-callout is-policy" role="alert">
                <div className="store-demo-callout-head">
                  <ShieldAlert size={15} />
                  <strong>
                    Requirement Edit Blocked ({formatAgent(state.pendingRequirementEdit.agent)})
                  </strong>
                </div>
                <p>
                  <code>{state.pendingRequirementEdit.qualifiedName}</code> is protected by the{" "}
                  <code>requirement-edit</code> separation policy.
                </p>
                <button
                  className="store-demo-action-btn"
                  onClick={() => controller.approveRequirementEdit()}
                  type="button"
                >
                  <ShieldCheck size={14} />
                  <span>Approve Requirement Edit</span>
                </button>
              </div>
            ) : null}

            {/* Latest / Inspected Transaction Result */}
            <div className="store-demo-section">
              <div className="store-demo-section-title">
                <span>Transaction Inspector</span>
              </div>
              {inspectedEvent ? (
                <TransactionInspector event={inspectedEvent} />
              ) : (
                <div className="store-demo-empty-box">
                  <p>
                    Click any scenario above to execute a real <code>TransactionalStore</code>{" "}
                    transaction against the live Checkout snapshot.
                  </p>
                </div>
              )}
            </div>

            {/* Transaction Log */}
            {state.events.length > 0 ? (
              <div className="store-demo-section">
                <div className="store-demo-section-title">
                  <span>Transaction Log ({state.events.length})</span>
                </div>
                <ul className="store-demo-event-log">
                  {state.events.map((ev) => {
                    const isSelected = inspectedEvent?.id === ev.id;
                    return (
                      <li key={ev.id}>
                        <button
                          className={`store-demo-event-row ${isSelected ? "is-selected" : ""}`}
                          onClick={() => setInspectedEventId(ev.id)}
                          type="button"
                        >
                          <span
                            className={`store-demo-status-dot ${
                              ev.result.ok
                                ? "is-ok"
                                : ev.result.reason === "cas-conflict"
                                  ? "is-conflict"
                                  : "is-error"
                            }`}
                          />
                          <span className={`store-demo-agent store-demo-agent-${ev.agent}`}>
                            {formatAgent(ev.agent)}
                          </span>
                          <span className="store-demo-event-title">{ev.title}</span>
                          <span className="store-demo-event-outcome">
                            {ev.result.ok ? "committed" : ev.result.reason}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ) : null}

            {/* Collapsible Freeform Edit Drawer */}
            <div className="store-demo-section store-demo-drawer">
              <button
                aria-expanded={drawerOpen}
                className="store-demo-drawer-toggle"
                onClick={() => setDrawerOpen((prev) => !prev)}
                type="button"
              >
                {drawerOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                <span>Freeform Edit Drawer</span>
                {state.selectedQualifiedName ? (
                  <code>{state.selectedQualifiedName}</code>
                ) : null}
              </button>

              {drawerOpen ? (
                <form className="store-demo-drawer-body" onSubmit={handleCustomSubmit}>
                  {!state.selectedQualifiedName ? (
                    <p className="store-demo-empty">
                      Select a definition in the left pane to edit its `.lisp` source.
                    </p>
                  ) : (
                    <>
                      <textarea
                        aria-label="Definition Lisp source"
                        className="store-demo-textarea"
                        onChange={(e) => setEditSource(e.target.value)}
                        rows={7}
                        spellCheck={false}
                        value={editSource}
                      />
                      <div className="store-demo-drawer-controls">
                        <label>
                          <span>Agent</span>
                          <select
                            onChange={(e) => setEditAgent(e.target.value as AgentId)}
                            value={editAgent}
                          >
                            <option value="agent-a">Agent A</option>
                            <option value="agent-b">Agent B</option>
                          </select>
                        </label>
                        <label>
                          <span>Class</span>
                          <select
                            onChange={(e) => setEditOpClass(e.target.value as OperationClass)}
                            value={editOpClass}
                          >
                            <option value="impl-edit">impl-edit</option>
                            <option value="requirement-edit">requirement-edit</option>
                          </select>
                        </label>
                        {editOpClass === "requirement-edit" ? (
                          <label className="store-demo-checkbox">
                            <input
                              checked={editApproved}
                              onChange={(e) => setEditApproved(e.target.checked)}
                              type="checkbox"
                            />
                            <span>Approved</span>
                          </label>
                        ) : null}
                        <button className="store-demo-submit-btn" type="submit">
                          Commit Transaction
                        </button>
                      </div>
                    </>
                  )}
                </form>
              ) : null}
            </div>
          </div>
        </div>

        {/* RIGHT PANE: Live Output (3 Tabs) */}
        <div className="store-demo-pane store-demo-output-pane" aria-label="Live store output">
          <div className="store-demo-output-tabs" role="tablist" aria-label="Output views">
            <button
              aria-selected={outputTab === "effect-ts"}
              className={outputTab === "effect-ts" ? "is-active" : ""}
              onClick={() => setOutputTab("effect-ts")}
              role="tab"
              type="button"
            >
              <Code2 size={14} />
              <span>Effect TypeScript</span>
            </button>
            <button
              aria-selected={outputTab === "lisp"}
              className={outputTab === "lisp" ? "is-active" : ""}
              onClick={() => setOutputTab("lisp")}
              role="tab"
              type="button"
            >
              <FileCode2 size={14} />
              <span>.lisp Projection</span>
            </button>
            <button
              aria-selected={outputTab === "diff"}
              className={outputTab === "diff" ? "is-active" : ""}
              onClick={() => setOutputTab("diff")}
              role="tab"
              type="button"
            >
              <GitCompare size={14} />
              <span>Snapshot Diff</span>
            </button>
          </div>

          <div className="store-demo-output-body">
            {outputTab === "effect-ts" ? (
              <div className="store-demo-code-panel">
                {state.effectTypeScriptDiagnostics.length > 0 ? (
                  <div className="store-demo-diag-banner">
                    {state.effectTypeScriptDiagnostics.map((msg, i) => (
                      <p key={i}>{msg}</p>
                    ))}
                  </div>
                ) : null}
                <TargetCodeView code={state.effectTypeScript} language="typescript" />
              </div>
            ) : null}

            {outputTab === "lisp" ? (
              <div className="store-demo-projection-list">
                {state.projectedSources.map((mod) => (
                  <article className="store-demo-projection-file" key={mod.id}>
                    <div className="store-demo-projection-head">
                      <code>{mod.id}</code>
                    </div>
                    <pre className="store-demo-pre">
                      <code>{mod.source}</code>
                    </pre>
                  </article>
                ))}
              </div>
            ) : null}

            {outputTab === "diff" ? (
              <SnapshotDiffView state={state} />
            ) : null}
          </div>
        </div>
      </section>
    </main>
  );
}

function ScenarioButton({
  scenario,
  onRun,
}: {
  readonly scenario: DemoScenarioMeta;
  readonly onRun: () => void;
}) {
  return (
    <button
      className={`store-demo-scenario-btn outcome-${scenario.expectedOutcome}`}
      onClick={onRun}
      title={scenario.summary}
      type="button"
    >
      <div className="store-demo-scenario-top">
        <span className="store-demo-scenario-label">{scenario.label}</span>
        <span className={`store-demo-agent store-demo-agent-${scenario.agent}`}>
          {formatAgent(scenario.agent)}
        </span>
      </div>
      <span className="store-demo-scenario-summary">{scenario.summary}</span>
    </button>
  );
}

function TransactionInspector({ event }: { readonly event: StoreDemoEvent }) {
  const { result } = event;
  const statusClass = result.ok
    ? "is-ok"
    : result.reason === "cas-conflict"
      ? "is-conflict"
      : "is-error";
  const statusLabel = result.ok
    ? "COMMITTED"
    : result.reason === "policy-violation"
      ? "POLICY VIOLATION"
      : result.reason === "cas-conflict"
        ? "CAS CONFLICT"
        : result.reason.toUpperCase();

  return (
    <article className={`store-demo-tx-card ${statusClass}`}>
      <div className="store-demo-tx-head">
        <span className={`store-demo-tx-status ${statusClass}`}>
          {result.ok ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />}
          <span>{statusLabel}</span>
        </span>
        <span className={`store-demo-agent store-demo-agent-${event.agent}`}>
          {formatAgent(event.agent)}
        </span>
        <code className="store-demo-tx-opclass">{event.operationClass}</code>
      </div>

      <h4 className="store-demo-tx-title">{event.title}</h4>

      <div className="store-demo-tx-meta">
        <span>
          Base: <code title={event.baseSnapshot}>{shortHash(event.baseSnapshot)}</code>
        </span>
        {result.ok ? (
          <span>
            New Head: <code title={result.snapshot.hash}>{shortHash(result.snapshot.hash)}</code>
          </span>
        ) : null}
      </div>

      {result.ok ? (
        <>
          <div className="store-demo-tx-metrics">
            <div className="store-demo-metric-box">
              <span>Typechecked</span>
              <strong>{result.metrics.typecheckedCount}</strong>
            </div>
            <div className="store-demo-metric-box">
              <span>Rebound</span>
              <strong>{result.metrics.reboundCount}</strong>
            </div>
            <div className="store-demo-metric-box">
              <span>Rebased</span>
              <strong>{result.metrics.rebased ? "Yes" : "No"}</strong>
            </div>
            <div className="store-demo-metric-box">
              <span>Cache Δ</span>
              <strong>
                +{event.cacheHitsDelta}h / +{event.cacheMissesDelta}m
              </strong>
            </div>
          </div>

          {event.retypecheckedDefs.length > 0 ? (
            <div className="store-demo-tx-list">
              <span>Re-typechecked:</span>
              <div className="store-demo-inline-codes">
                {event.retypecheckedDefs.map((name) => (
                  <code key={name}>{name}</code>
                ))}
              </div>
            </div>
          ) : null}

          {event.cachedDefs.length > 0 ? (
            <div className="store-demo-tx-list">
              <span>Served from EvidenceCache:</span>
              <div className="store-demo-inline-codes">
                {event.cachedDefs.map((name) => (
                  <code className="is-cached" key={name}>
                    {name}
                  </code>
                ))}
              </div>
            </div>
          ) : null}
        </>
      ) : (
        <div className="store-demo-tx-failure">
          <p className="store-demo-tx-message">{result.message}</p>

          {result.policyViolations && result.policyViolations.length > 0 ? (
            <ul className="store-demo-violation-list">
              {result.policyViolations.map((v, i) => (
                <li key={`${v.rule}-${v.qualifiedName ?? i}`}>
                  <div className="store-demo-violation-head">
                    <span className="store-demo-tag store-demo-tag-error">{v.rule}</span>
                    {v.qualifiedName ? <code>{v.qualifiedName}</code> : null}
                  </div>
                  <p>{v.message}</p>
                </li>
              ))}
            </ul>
          ) : null}

          {result.conflict ? (
            <div className="store-demo-conflict-box">
              <div className="store-demo-conflict-heads">
                <span>
                  Base: <code>{shortHash(result.conflict.baseSnapshot)}</code>
                </span>
                <span>
                  Head: <code>{shortHash(result.conflict.headSnapshot)}</code>
                </span>
              </div>
              <ul className="store-demo-violation-list">
                {result.conflict.conflicts.map((c, i) => (
                  <li key={`${c.qualifiedName}-${i}`}>
                    <div className="store-demo-violation-head">
                      <span className="store-demo-tag store-demo-tag-conflict">{c.reason}</span>
                      <code>{c.qualifiedName}</code>
                    </div>
                    <p>{c.message}</p>
                    <div className="store-demo-conflict-hashes">
                      {c.baseHash ? <span>base: <code>{shortHash(c.baseHash)}</code></span> : null}
                      {c.headHash ? <span>head: <code>{shortHash(c.headHash)}</code></span> : null}
                      {c.proposedHash ? (
                        <span>proposed: <code>{shortHash(c.proposedHash)}</code></span>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {result.diagnostics && result.diagnostics.length > 0 ? (
            <ul className="store-demo-violation-list">
              {result.diagnostics.map((d, i) => (
                <li key={i}>
                  {d.qualifiedName ? <code>{d.qualifiedName}</code> : null}
                  <p>{d.message}</p>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      )}
    </article>
  );
}

function SnapshotDiffView({ state }: { readonly state: StoreDemoState }) {
  const diff = state.snapshotDiff;
  if (!diff) {
    return (
      <div className="store-demo-diff-empty">
        <p>
          No snapshot diff yet — the store is on its initial seed snapshot{" "}
          <code>{state.shortHeadSnapshot}</code>. Commit a transaction to inspect structural{" "}
          <code>diffSnapshots</code> output.
        </p>
      </div>
    );
  }

  const totalChanges =
    diff.added.length + diff.updated.length + diff.removed.length + diff.renamed.length;

  return (
    <div className="store-demo-diff-view">
      <div className="store-demo-diff-header">
        <code title={diff.fromSnapshot}>{shortHash(diff.fromSnapshot)}</code>
        <span>→</span>
        <code title={diff.toSnapshot}>{shortHash(diff.toSnapshot)}</code>
        <span className="store-demo-diff-count">
          {totalChanges} change{totalChanges === 1 ? "" : "s"}
        </span>
      </div>

      {diff.updated.length > 0 ? (
        <div className="store-demo-diff-group">
          <h4>Updated ({diff.updated.length})</h4>
          {diff.updated.map((u) => (
            <div className="store-demo-diff-card is-updated" key={u.qualifiedName}>
              <div className="store-demo-diff-card-top">
                <strong>{u.qualifiedName}</strong>
                <span
                  className={`store-demo-tag ${
                    u.interfaceChanged ? "store-demo-tag-error" : "store-demo-tag-ok"
                  }`}
                >
                  {u.interfaceChanged ? "interface-changed" : "same-interface"}
                </span>
              </div>
              <div className="store-demo-diff-hashes">
                <code title={u.oldHash}>{shortHash(u.oldHash)}</code>
                <span>→</span>
                <code title={u.newHash}>{shortHash(u.newHash)}</code>
              </div>
              {u.oldSignature || u.newSignature ? (
                <div className="store-demo-diff-sig">
                  <code>{u.newSignature ?? u.oldSignature}</code>
                </div>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}

      {diff.added.length > 0 ? (
        <div className="store-demo-diff-group">
          <h4>Added ({diff.added.length})</h4>
          {diff.added.map((a) => (
            <div className="store-demo-diff-card is-added" key={a.qualifiedName}>
              <div className="store-demo-diff-card-top">
                <strong>{a.qualifiedName}</strong>
                <span className="store-demo-kind">{a.kind}</span>
              </div>
              <code title={a.hash}>{shortHash(a.hash)}</code>
            </div>
          ))}
        </div>
      ) : null}

      {diff.renamed.length > 0 ? (
        <div className="store-demo-diff-group">
          <h4>Renamed ({diff.renamed.length})</h4>
          {diff.renamed.map((r) => (
            <div className="store-demo-diff-card" key={`${r.from}-${r.to}`}>
              <code>{r.from}</code> → <code>{r.to}</code> (<code>{shortHash(r.hash)}</code>)
            </div>
          ))}
        </div>
      ) : null}

      {diff.removed.length > 0 ? (
        <div className="store-demo-diff-group">
          <h4>Removed ({diff.removed.length})</h4>
          {diff.removed.map((r) => (
            <div className="store-demo-diff-card is-removed" key={r.qualifiedName}>
              <div className="store-demo-diff-card-top">
                <strong>{r.qualifiedName}</strong>
                <span className="store-demo-kind">{r.kind}</span>
              </div>
              <code title={r.hash}>{shortHash(r.hash)}</code>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function formatAgent(agent: AgentId): string {
  return agent === "agent-a" ? "Agent A" : "Agent B";
}
