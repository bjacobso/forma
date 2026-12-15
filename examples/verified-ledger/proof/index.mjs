import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_LAWS_PATH = resolve(__dirname, "../laws.lisp");

const TRANSITION_REL_PATH = "examples/verified-ledger/transition.lisp";
const LAWS_REL_PATH = "examples/verified-ledger/laws.lisp";

const STANDARD_LEAN_AXIOMS = new Set(["propext", "Quot.sound", "Classical.choice"]);

async function loadPublicForma(specifier, workspaceDistFallback) {
  try {
    return await import(specifier);
  } catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
    return await import(new URL(workspaceDistFallback, import.meta.url));
  }
}

const { parse, typecheck, evaluate } = await loadPublicForma(
  "@forma-language/forma",
  "../../../packages/forma/dist/index.mjs",
);
const {
  elaborateSymbolicProgram,
  emitSmtLib2,
  smtBackend,
  verifyWithBackends,
} = await loadPublicForma(
  "@forma-language/forma/verification",
  "../../../packages/forma/dist/verification.mjs",
);
const { createLeanBackend, createZ3CliAdapter } = await loadPublicForma(
  "@forma-language/forma/node",
  "../../../packages/forma/dist/node.mjs",
);

function sha256Hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function normalizeSha256(digest) {
  return digest.startsWith("sha256:") ? digest : `sha256:${digest}`;
}

function deriveLawGroup(name) {
  const match = /^(L[1-5])(?:[-_]|$)/.exec(name);
  return match ? match[1] : null;
}

function mapComposedSpan(span, composed) {
  const composedStartLine = span?.startLine ?? 1;
  let composedEndLine = span?.endLine ?? composedStartLine;
  if (
    composedEndLine === composedStartLine &&
    typeof span?.startOffset === "number" &&
    typeof span?.endOffset === "number" &&
    span.endOffset > span.startOffset
  ) {
    const slice = composed.source.slice(span.startOffset, span.endOffset);
    composedEndLine = composedStartLine + (slice.match(/\n/g) ?? []).length;
  }
  const column = span?.startColumn ?? span?.startCol ?? 1;
  if (composedStartLine >= composed.lawsStartLine) {
    const startLine = composedStartLine - composed.lawsStartLine + 1;
    const endLine = Math.max(startLine, composedEndLine - composed.lawsStartLine + 1);
    return {
      file: LAWS_REL_PATH,
      line: startLine,
      startLine,
      endLine,
      column,
      composedStartLine,
    };
  }
  return {
    file: TRANSITION_REL_PATH,
    line: composedStartLine,
    startLine: composedStartLine,
    endLine: Math.max(composedStartLine, composedEndLine),
    column,
    composedStartLine,
  };
}

function formatFormaValue(value) {
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return value < 0 ? `(- 0 ${-value})` : String(value);
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const entries = Object.entries(value)
      .map(([k, v]) => `:${k} ${formatFormaValue(v)}`)
      .join(" ");
    return `{${entries}}`;
  }
  throw new Error(`Unsupported symbolic value for evaluator replay: ${String(value)}`);
}

/**
 * Replace top-level obligation spans (`(prove ...)` / `(solve ...)`) with spaces
 * while preserving newlines so line numbers remain aligned with the composed source.
 */
function stripObligationsPreservingLines(composedSource, obligations) {
  if (obligations.length === 0) return composedSource;
  const chars = [...composedSource];
  for (const ob of obligations) {
    const start = ob.span?.startOffset;
    const end = ob.span?.endOffset;
    if (typeof start === "number" && typeof end === "number" && start >= 0 && end <= chars.length) {
      for (let i = start; i < end; i++) {
        if (chars[i] !== "\n" && chars[i] !== "\r") {
          chars[i] = " ";
        }
      }
    }
  }
  return chars.join("");
}

function classifyUnknownGrade(reason) {
  const text = typeof reason === "string" ? reason : "";
  if (/ENOENT|unavailable|not found|spawn .* ENOENT/i.test(text)) {
    return "unavailable";
  }
  if (/timed?\s*out|timeout|SIGKILL/i.test(text)) {
    return "timeout";
  }
  return "unknown";
}

function mapAnswerToGrade(answer, backendName) {
  switch (answer.status) {
    case "unsat":
      return backendName === "lean" ? "unknown" : "z3-unsat";
    case "checked":
      return "lean-checked";
    case "counterexample":
      return answer.revalidated === true ? "replayed-counterexample" : "unknown";
    case "witness":
      return answer.revalidated === true ? "replayed-witness" : "unknown";
    case "unsupported":
      return "unsupported";
    case "unknown":
    default:
      return classifyUnknownGrade(answer.reason);
  }
}

/**
 * Load the canonical pure laws file (`examples/verified-ledger/laws.lisp`) and its SHA-256 digest.
 */
export function loadLawsSource(customPath = DEFAULT_LAWS_PATH) {
  const path = resolve(customPath);
  const source = readFileSync(path, "utf8");
  return {
    path,
    source,
    sha256: sha256Hex(source),
  };
}

/**
 * Compose `transition.lisp` verbatim with `laws.lisp`, recording exact line offsets
 * so spans map cleanly back to the original authored files.
 */
export function composeSymbolicSource(transitionSource, lawsSource) {
  const resolvedLaws = lawsSource === undefined ? loadLawsSource().source : lawsSource;
  const normalizedTransition = transitionSource.endsWith("\n")
    ? transitionSource
    : `${transitionSource}\n`;
  const transitionLines = normalizedTransition.split("\n").length - 1;
  const lawsStartLine = transitionLines + 2; // 1 blank separator line between transition and laws
  const source = `${normalizedTransition}\n${resolvedLaws}`;
  return {
    source,
    sha256: sha256Hex(source),
    transitionLines,
    lawsStartLine,
  };
}

/**
 * Return the source-linked obligation inventory for the composed transition + laws program.
 */
export function getObligationInventory(transitionSource, lawsSource) {
  const composed = composeSymbolicSource(transitionSource, lawsSource);
  const program = elaborateSymbolicProgram(composed.source, {
    sourceId: LAWS_REL_PATH,
  });
  if (!program.ok) {
    const messages = program.diagnostics.map((d) => d.message).join("; ");
    throw new Error(`Symbolic elaboration failed: ${messages}`);
  }
  return program.obligations.map((ob) => {
    const loc = mapComposedSpan(ob.span, composed);
    return {
      id: ob.name,
      lawGroup: deriveLawGroup(ob.name),
      name: ob.name,
      kind: ob.kind,
      description: ob.description ?? null,
      file: loc.file,
      line: loc.line,
      startLine: loc.startLine,
      endLine: loc.endLine,
      column: loc.column,
      vars: ob.vars.map((v) => ({ name: v.name, sort: v.sort.kind })),
      hasWhen: ob.when !== undefined,
    };
  });
}

/**
 * For every guarded law in L1-L5, generate a real SMT-LIB2 satisfiability query via Z3,
 * extract a satisfying witness assignment, and independently replay it in `@forma-language/forma`'s
 * `evaluate()` to verify that the guard evaluates to `true` (proving no law is vacuously true).
 */
export async function checkGuardSatisfiability(transitionSource, lawsSource, options = {}) {
  const z3Path = options.z3Path ?? "z3";
  const timeoutMs = options.timeoutMs ?? 15_000;

  const composed = composeSymbolicSource(transitionSource, lawsSource);
  const program = elaborateSymbolicProgram(composed.source, {
    sourceId: LAWS_REL_PATH,
  });
  if (!program.ok) {
    return {
      ok: false,
      error: "Symbolic elaboration failed.",
      diagnostics: program.diagnostics,
      checkedCount: 0,
      allSatisfiable: false,
      solverVersion: null,
      witnesses: [],
    };
  }
  if (program.obligations.length === 0) {
    return {
      ok: false,
      error: "No symbolic obligations found; cannot verify guard satisfiability.",
      diagnostics: [],
      checkedCount: 0,
      allSatisfiable: false,
      solverVersion: null,
      witnesses: [],
    };
  }

  const definitionsSource = stripObligationsPreservingLines(composed.source, program.obligations);
  const envEval = await evaluate({
    source: definitionsSource,
    sourceId: "verified-ledger-definitions.lisp",
  });
  if (envEval.diagnostics.length > 0 || !envEval.env) {
    return {
      ok: false,
      error: `Failed to evaluate definitions for guard replay: ${envEval.diagnostics.map((d) => d.message).join("; ")}`,
      diagnostics: envEval.diagnostics,
      checkedCount: 0,
      allSatisfiable: false,
      solverVersion: null,
      witnesses: [],
    };
  }

  const backend = smtBackend(createZ3CliAdapter({ binary: z3Path, timeoutMs }));
  const guarded = program.obligations.filter((ob) => ob.when !== undefined);
  const witnesses = [];
  let solverVersion = null;

  for (const ob of guarded) {
    const loc = mapComposedSpan(ob.span, composed);
    const guardObligation = {
      kind: "solve",
      name: `${ob.name}__guard`,
      vars: ob.vars,
      flattenedVars: ob.flattenedVars,
      enums: ob.enums,
      where: ob.when,
      rawWhere: ob.rawWhen,
      span: ob.span,
    };
    const artifact = emitSmtLib2(guardObligation);
    const answer = await backend.verify(guardObligation, timeoutMs);
    if (answer.version && !solverVersion) {
      solverVersion = answer.version;
    }

    if (answer.status === "model" && answer.model) {
      // Extract the verbatim authored `:when` S-expr using its source offsets.
      const rawLoc = ob.rawWhen?.loc;
      if (!rawLoc || typeof rawLoc.start !== "number" || typeof rawLoc.end !== "number") {
        witnesses.push({
          id: ob.name,
          lawGroup: deriveLawGroup(ob.name),
          name: ob.name,
          file: loc.file,
          line: loc.line,
          column: loc.column,
          status: "unknown",
          grade: "unknown",
          witness: answer.model,
          revalidated: false,
          replayValue: null,
          artifact,
          solverVersion: answer.version ?? null,
          reason: "Missing rawWhen source offsets for evaluator replay.",
        });
        continue;
      }

      const whenExpr = composed.source.slice(rawLoc.start, rawLoc.end);
      const bindings = ob.vars
        .map((v) => `${v.name} ${formatFormaValue(answer.model[v.name])}`)
        .join(" ");
      const replayExpr = `(let [${bindings}] ${whenExpr})`;
      const replay = await evaluate({
        source: replayExpr,
        sourceId: `${ob.name}-guard-replay.lisp`,
        env: envEval.env,
      });

      const replayOk = replay.diagnostics.length === 0 && replay.value === true;
      witnesses.push({
        id: ob.name,
        lawGroup: deriveLawGroup(ob.name),
        name: ob.name,
        file: loc.file,
        line: loc.line,
        column: loc.column,
        status: replayOk ? "witness" : "unknown",
        grade: replayOk ? "replayed-witness" : "unknown",
        witness: answer.model,
        revalidated: replayOk,
        replayValue: replay.diagnostics.length === 0 ? replay.value : null,
        artifact,
        solverVersion: answer.version ?? null,
        reason: replayOk
          ? null
          : replay.diagnostics.length > 0
            ? replay.diagnostics.map((d) => d.message).join("; ")
            : `Guard witness replayed to ${String(replay.value)} instead of true.`,
      });
    } else if (answer.status === "unsat") {
      witnesses.push({
        id: ob.name,
        lawGroup: deriveLawGroup(ob.name),
        name: ob.name,
        file: loc.file,
        line: loc.line,
        column: loc.column,
        status: "unsat",
        grade: "unknown",
        witness: null,
        revalidated: false,
        replayValue: null,
        artifact,
        solverVersion: answer.version ?? null,
        reason: "Guard premise is unsatisfiable (vacuous law).",
      });
    } else {
      const grade = classifyUnknownGrade(answer.reason);
      witnesses.push({
        id: ob.name,
        lawGroup: deriveLawGroup(ob.name),
        name: ob.name,
        file: loc.file,
        line: loc.line,
        column: loc.column,
        status: answer.status,
        grade,
        witness: null,
        revalidated: false,
        replayValue: null,
        artifact,
        solverVersion: answer.version ?? null,
        reason: answer.reason ?? "Guard satisfiability query failed.",
      });
    }
  }

  const allSatisfiable =
    witnesses.length > 0 && witnesses.every((w) => w.status === "witness" && w.revalidated === true);

  return {
    ok: true,
    checkedCount: witnesses.length,
    allSatisfiable,
    solverVersion,
    witnesses,
  };
}

/**
 * Evaluate each law's authored `:when` guard across a corpus of transfer inputs
 * using the real Forma evaluator, returning exact per-law runtime hit counts.
 */
export async function countLawGuardHits(transitionSource, lawsSource, cases) {
  const composed = composeSymbolicSource(transitionSource, lawsSource);
  const program = elaborateSymbolicProgram(composed.source, {
    sourceId: LAWS_REL_PATH,
  });
  if (!program.ok) {
    throw new Error(
      `Symbolic elaboration failed during guard hit counting: ${program.diagnostics.map((d) => d.message).join("; ")}`,
    );
  }
  const definitionsSource = stripObligationsPreservingLines(composed.source, program.obligations);
  const envEval = await evaluate({
    source: definitionsSource,
    sourceId: "verified-ledger-guard-hits-defs.lisp",
  });
  if (envEval.diagnostics.length > 0 || !envEval.env) {
    throw new Error(
      `Failed to evaluate definitions for guard hit counting: ${envEval.diagnostics.map((d) => d.message).join("; ")}`,
    );
  }

  const hitsByLawId = new Map();
  for (const ob of program.obligations) {
    if (!ob.rawWhen?.loc || typeof ob.rawWhen.loc.start !== "number" || typeof ob.rawWhen.loc.end !== "number") {
      hitsByLawId.set(ob.name, cases.length);
      continue;
    }
    const whenExpr = composed.source.slice(ob.rawWhen.loc.start, ob.rawWhen.loc.end);
    const callList = cases
      .map(
        (c) =>
          `(guard-pred ${formatFormaValue(c.debitBefore)} ${formatFormaValue(c.creditBefore)} ${formatFormaValue(c.amount)} ${formatFormaValue(c.sameAccount)})`,
      )
      .join(" ");
    const batchExpr = `(let [guard-pred (fn [a b n s] ${whenExpr})] [${callList}])`;
    const res = await evaluate({
      source: batchExpr,
      sourceId: `${ob.name}-guard-hits.lisp`,
      env: envEval.env,
    });
    if (res.diagnostics.length > 0 || !Array.isArray(res.value)) {
      throw new Error(
        `Guard hit evaluation failed for ${ob.name}: ${res.diagnostics.map((d) => d.message).join("; ")}`,
      );
    }
    let hits = 0;
    for (const v of res.value) {
      if (v === true) hits++;
    }
    hitsByLawId.set(ob.name, hits);
  }
  return hitsByLawId;
}

/**
 * Typecheck and symbolically verify `transitionSource` against `laws.lisp` (or custom `lawsSource`)
 * using real Z3 and Lean backends via `@forma-language/forma/verification` and `@forma-language/forma/node`.
 *
 * Fails closed on:
 * - Forma parse or HM typecheck errors (checked separately per Card 0B finding)
 * - Symbolic elaboration errors
 * - Zero obligations (empty lawsSource never passes)
 * - Contradictory proof + replayed counterexample on the same obligation
 * - Non-standard Lean axioms
 */
export async function verifyTransitionLaws(transitionSource, options = {}) {
  const {
    lawsSource,
    z3Path = "z3",
    leanPath = "lean",
    includeZ3 = true,
    includeLean = true,
    customBackends,
    timeoutMs = 15_000,
  } = options;

  const composed = composeSymbolicSource(transitionSource, lawsSource);

  // 1. Separate parse + HM typecheck on transitionSource so type errors are never swallowed
  // (per Card 0B finding that symbolic elaboration catches and discards HM diagnostics).
  const parsedTransition = parse({ source: transitionSource, sourceId: TRANSITION_REL_PATH });
  if (parsedTransition.diagnostics.length > 0) {
    return {
      ok: false,
      error: "Parse failed on transition source.",
      composedSha256: `sha256:${composed.sha256}`,
      transitionLines: composed.transitionLines,
      lawsStartLine: composed.lawsStartLine,
      typecheck: { ok: false, phase: "parse", diagnostics: parsedTransition.diagnostics },
      diagnostics: parsedTransition.diagnostics,
      obligations: [],
      evidence: [],
      solverVersions: {},
    };
  }
  const checkedTransition = typecheck({ source: transitionSource, sourceId: TRANSITION_REL_PATH });
  if (checkedTransition.diagnostics.length > 0) {
    return {
      ok: false,
      error: "Typecheck failed on transition source.",
      composedSha256: `sha256:${composed.sha256}`,
      transitionLines: composed.transitionLines,
      lawsStartLine: composed.lawsStartLine,
      typecheck: { ok: false, phase: "typecheck", diagnostics: checkedTransition.diagnostics },
      diagnostics: checkedTransition.diagnostics,
      obligations: [],
      evidence: [],
      solverVersions: {},
    };
  }

  // 2. Elaborate symbolic obligations and fail closed on 0 obligations.
  const program = elaborateSymbolicProgram(composed.source, {
    sourceId: LAWS_REL_PATH,
  });
  if (!program.ok) {
    return {
      ok: false,
      error: "Symbolic elaboration failed.",
      composedSha256: `sha256:${composed.sha256}`,
      transitionLines: composed.transitionLines,
      lawsStartLine: composed.lawsStartLine,
      typecheck: { ok: true, phase: "typecheck", diagnostics: [] },
      diagnostics: program.diagnostics,
      obligations: [],
      evidence: [],
      solverVersions: {},
    };
  }
  if (program.obligations.length === 0) {
    return {
      ok: false,
      error: "No symbolic obligations found; empty obligation set fails closed.",
      composedSha256: `sha256:${composed.sha256}`,
      transitionLines: composed.transitionLines,
      lawsStartLine: composed.lawsStartLine,
      typecheck: { ok: true, phase: "typecheck", diagnostics: [] },
      diagnostics: [],
      obligations: [],
      evidence: [],
      solverVersions: {},
    };
  }

  // Also typecheck pure definitions in laws.lisp (e.g., `in-domain?`) alongside transition.lisp.
  const defsSource = stripObligationsPreservingLines(composed.source, program.obligations);
  const checkedDefs = typecheck({ source: defsSource, sourceId: LAWS_REL_PATH });
  if (checkedDefs.diagnostics.length > 0) {
    return {
      ok: false,
      error: "Typecheck failed on composed definitions.",
      composedSha256: `sha256:${composed.sha256}`,
      transitionLines: composed.transitionLines,
      lawsStartLine: composed.lawsStartLine,
      typecheck: { ok: false, phase: "typecheck", diagnostics: checkedDefs.diagnostics },
      diagnostics: checkedDefs.diagnostics,
      obligations: [],
      evidence: [],
      solverVersions: {},
    };
  }

  // 3. Configure backends.
  const backends = [];
  if (Array.isArray(customBackends)) {
    backends.push(...customBackends);
  } else {
    if (includeZ3) {
      backends.push(smtBackend(createZ3CliAdapter({ binary: z3Path, timeoutMs })));
    }
    if (includeLean) {
      backends.push(createLeanBackend({ binary: leanPath }));
    }
  }
  if (backends.length === 0) {
    return {
      ok: false,
      error: "No verification backends enabled.",
      composedSha256: `sha256:${composed.sha256}`,
      transitionLines: composed.transitionLines,
      lawsStartLine: composed.lawsStartLine,
      typecheck: { ok: true, phase: "typecheck", diagnostics: [] },
      diagnostics: [],
      obligations: [],
      evidence: [],
      solverVersions: {},
    };
  }

  // 4. Execute backends via public `verifyWithBackends`.
  const report = await verifyWithBackends(composed.source, backends, {
    sourceId: LAWS_REL_PATH,
    timeoutMs,
  });

  const obligations = program.obligations.map((ob) => {
    const loc = mapComposedSpan(ob.span, composed);
    return {
      id: ob.name,
      lawGroup: deriveLawGroup(ob.name),
      name: ob.name,
      kind: ob.kind,
      description: ob.description ?? null,
      file: loc.file,
      line: loc.line,
      startLine: loc.startLine,
      endLine: loc.endLine,
      column: loc.column,
      vars: ob.vars.map((v) => ({ name: v.name, sort: v.sort.kind })),
      hasWhen: ob.when !== undefined,
    };
  });

  const solverVersions = {};
  const evidence = [];

  for (const row of report.evidence) {
    const loc = mapComposedSpan(row.span, composed);
    const answer = row.answer;
    let grade = mapAnswerToGrade(answer, row.backend);
    let reason = answer.reason ?? null;

    // Enforce standard-axioms-only for Lean proofs.
    if (grade === "lean-checked") {
      const axioms = Array.isArray(answer.axioms) ? answer.axioms : null;
      if (!axioms || axioms.some((ax) => !STANDARD_LEAN_AXIOMS.has(ax))) {
        grade = "unknown";
        reason = `Unexpected Lean axioms: ${JSON.stringify(axioms)}`;
      }
    }

    if (answer.version && !solverVersions[row.backend]) {
      solverVersions[row.backend] = answer.version;
    }

    evidence.push({
      lawId: row.name,
      lawGroup: deriveLawGroup(row.name),
      name: row.name,
      kind: row.kind,
      description: row.description ?? null,
      obligationHash: normalizeSha256(row.obligationHash),
      backend: row.backend,
      translator: row.translator,
      assumptions: [...row.assumptions],
      span: {
        file: loc.file,
        line: loc.line,
        startLine: loc.startLine,
        endLine: loc.endLine,
        column: loc.column,
      },
      status: answer.status,
      grade,
      version: answer.version ?? null,
      axioms: answer.status === "checked" ? [...(answer.axioms ?? [])] : null,
      artifact: answer.artifact ?? null,
      model: answer.model ?? null,
      revalidated: answer.revalidated === true,
      reason,
    });
  }

  // 5. Contradiction check (RFC 0032): proof + replayed-counterexample on same obligation fails closed.
  const gradesByObligation = new Map();
  for (const row of evidence) {
    const key = `${row.lawId}::${row.obligationHash}`;
    if (!gradesByObligation.has(key)) gradesByObligation.set(key, new Set());
    gradesByObligation.get(key).add(row.grade);
  }
  const contradictions = [];
  for (const [key, grades] of gradesByObligation.entries()) {
    const hasProof = grades.has("z3-unsat") || grades.has("lean-checked");
    const hasCounterexample = grades.has("replayed-counterexample");
    if (hasProof && hasCounterexample) {
      contradictions.push(key);
    }
  }

  const allProved =
    contradictions.length === 0 &&
    evidence.length > 0 &&
    evidence.every((e) => e.grade === "z3-unsat" || e.grade === "lean-checked");

  return {
    ok: report.diagnostics.length === 0 && contradictions.length === 0,
    ...(contradictions.length > 0
      ? { error: `Contradictory proof and counterexample for: ${contradictions.join(", ")}` }
      : {}),
    sourceHash: report.sourceHash,
    composedSha256: `sha256:${composed.sha256}`,
    transitionLines: composed.transitionLines,
    lawsStartLine: composed.lawsStartLine,
    semanticsVersion: report.semanticsVersion,
    typecheck: { ok: true, phase: "typecheck", diagnostics: [] },
    diagnostics: report.diagnostics,
    obligations,
    evidence,
    solverVersions,
    summary: {
      obligationCount: obligations.length,
      evidenceCount: evidence.length,
      allProved,
      contradictions,
    },
  };
}
