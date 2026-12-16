import { parse, toSExprMany, type SExpr } from "@forma-language/core/reader";
import { contentDigest } from "./checkpoint.js";
import {
  createFiniteDomainSolverAdapter,
  smtBackend,
  type VerificationBackend,
} from "@forma-language/prelude-symbolic";
import type { SemanticRevisionHandle, SemanticTypedValue } from "@forma-language/semantic";
import { SemanticHost } from "./ts-host.js";
import { verifyRevision } from "./verification.js";

const fail = (message: string): never => {
  throw new Error(message);
};
function range(min: number, max: number) {
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || max < min || max - min > 4095)
    fail("Expected ordered integer bounds spanning at most 4096 values");
  return { min, max };
}

export async function verifyWindow(
  host: SemanticHost,
  sessionId: string,
  revision: SemanticRevisionHandle,
  laws: string,
  min: number,
  max: number,
  additional: readonly VerificationBackend[] = [],
) {
  if (typeof laws !== "string" || laws.length > 4096)
    fail("Expected up to 4096 characters of prove/solve forms");
  const intBounds = range(min, max);
  if (toSExprMany(parse(laws).redTree).length > 4) fail("Verify up to four laws per request");
  const backends = [
    smtBackend(createFiniteDomainSolverAdapter({ intBounds, maxCombinations: 4096 })),
    ...additional,
  ];
  const { report, lawsDigest } = await verifyRevision(host, {
    sessionId,
    revision,
    laws,
    backends,
    timeoutMs: 2000,
  });
  if (!report.evidence.length || report.diagnostics.some((d) => d.severity === "error"))
    fail(report.diagnostics.map((d) => d.message).join("\n") || "No verification evidence");
  // Drop generated backend source, never the qualifications on a verdict.
  const evidence = report.evidence.map(({ answer, ...entry }) => {
    const { artifact, ...summary } = answer;
    return { ...entry, answer: summary };
  });
  const result = { graphDigest: revision.graphDigest, lawsDigest, intBounds, ...report, evidence };
  if (JSON.stringify(result).length > 65536) fail("Verification evidence too large. Split the laws.");
  return result;
}

function vector(x?: SExpr) {
  return x?._tag === "Vector" ? x.items : fail("Expected a vector");
}
function symbol(x?: SExpr) {
  return x?._tag === "Sym" ? x.name : fail("Expected a name");
}
function integer(x?: SExpr) {
  return x?._tag === "Num" && x.numericKind !== "float" && Number.isSafeInteger(x.value)
    ? x.value
    : fail("Expected a safe integer");
}
function arg(x: SExpr): SemanticTypedValue {
  if (x._tag === "Bool") return { kind: "bool", value: x.value };
  if (x._tag === "Str") return { kind: "string", value: x.value };
  return { kind: "int", value: integer(x) };
}
function call(x?: SExpr) {
  return x?._tag === "List" ? x.items : fail("Expected an operation");
}

/** A small domain language over Forma's reader. Only named revisions and literal data
 * cross the planning boundary. No IO, ambient session, arbitrary callbacks or paths. */
export async function runExperiment(source: string) {
  if (typeof source !== "string" || source.length > 32768)
    fail("Expected up to 32768 characters of experiment source");
  const parsed = parse(source);
  if (parsed.errors.length) fail(parsed.errors[0]!.message);
  const forms = toSExprMany(parsed.redTree);
  const [head, bindings, body, ...extra] = call(forms[0]);
  if (forms.length !== 1 || symbol(head) !== "let" || extra.length)
    fail("Expected (let [bindings] [observations])");
  const defs = vector(bindings);
  const ops = vector(body);
  if (!defs.length || defs.length % 2 || defs.length > 16 || !ops.length || ops.length > 8)
    fail("Expected 1–8 bindings and 1–8 observations");
  const strings = new Map<string, string>();
  const revisions = new Map<string, SemanticRevisionHandle>();
  const lookup = (x?: SExpr) => revisions.get(symbol(x)) ?? fail("Unknown revision");
  const text = (x?: SExpr) =>
    x?._tag === "Str" ? x.value : (strings.get(symbol(x)) ?? fail("Expected a string or bound string"));
  function fragment(node?: SExpr) {
    if (node?._tag !== "Vector") return text(node);
    const items = vector(node);
    if (!items.length || items.some((x) => x._tag !== "List"))
      fail("Expected a nonempty vector of source forms");
    return source.slice(items[0]!.loc.start, items.at(-1)!.loc.end);
  }
  const host = new SemanticHost();
  const { sessionId } = await host.openSession();
  const moduleId = "policy.lisp";
  try {
    for (let i = 0; i < defs.length; i += 2) {
      const name = symbol(defs[i]);
      if (strings.has(name) || revisions.has(name)) fail("Duplicate binding " + name);
      const value = defs[i + 1]!;
      if (value._tag === "Str" || value._tag === "Vector") {
        strings.set(name, fragment(value));
        continue;
      }
      const [op, a, b, ...rest] = call(value);
      const result =
        symbol(op) === "pin" && !b
          ? await host.semanticPin({
              sessionId,
              entryModuleId: moduleId,
              modules: [{ sourceId: moduleId, source: fragment(a) }],
            })
          : symbol(op) === "try" && b && !rest.length
            ? await host.semanticTry({
                sessionId,
                base: lookup(a),
                edits: [{ kind: "replace-source", moduleId, source: fragment(b) }],
              })
            : fail("Expected (pin source) or (try base replacement)");
      if (!result.ok) throw new Error(result.message);
      revisions.set(name, result.revision);
    }
    const results = [];
    for (const expression of ops) {
      const [head, a, b, c, d, ...rest] = call(expression);
      const op = symbol(head);
      if (!d || rest.length) fail("Each observation takes four arguments");
      if (op === "verify") {
        results.push({
          op,
          revision: symbol(a),
          ...(await verifyWindow(host, sessionId, lookup(a), fragment(b), integer(c), integer(d))),
        });
        continue;
      }
      const request = {
        sessionId,
        left: lookup(a),
        right: lookup(b),
        observation: { moduleId, exportName: text(c) },
      };
      const pair = { op, left: symbol(a), right: symbol(b), observation: request.observation };
      const inputs = vector(d);
      if (inputs.length > 32) fail("At most 32 cases or domains");
      if (op === "compare") {
        const cases = inputs.map((row, i) => ({ id: String(i), args: vector(row).map(arg) }));
        const result = await host.semanticCompare({ ...request, cases });
        if (!result.ok) throw new Error(result.message);
        const { left, right, ...report } = result.report;
        results.push({ ...pair, cases, report });
      } else if (op === "distinguish") {
        const argDomains = inputs.map((x) => {
          if (x._tag === "Vector") return { kind: "finite" as const, values: x.items.map(arg) };
          const [kind, min, max, ...rest] = call(x);
          if (symbol(kind) !== "int" || rest.length || integer(min) > integer(max))
            fail("Expected (int min max)");
          return { kind: "int" as const, min: integer(min), max: integer(max) };
        });
        const result = await host.semanticDistinguish({
          ...request,
          argDomains,
          maxGeneratedCases: 32,
          maxShrinkSteps: 8,
        });
        if (!result.ok) throw new Error(result.message);
        const { status, smallestObservedWitness, budgetExhausted, disclaimer, report } = result.report;
        results.push({
          ...pair,
          status,
          smallestObservedWitness,
          budgetExhausted,
          disclaimer,
          comparisonDigest: report.comparisonDigest,
        });
      } else fail("Unknown observation " + op);
    }
    const graphs = [...revisions].map(([name, { graphDigest, profileDigest }]) => ({
      name,
      graphDigest,
      profileDigest,
    }));
    const data = { version: "forma-experiment/v1" as const, source, graphs, results };
    return { ...data, digest: contentDigest(data) };
  } finally {
    await host.closeSession({ sessionId });
  }
}

export type ExperimentBundle = Awaited<ReturnType<typeof runExperiment>>;

/** Integrity relative to a digest is not authentication. */
export async function replayExperiment(bundle: ExperimentBundle) {
  const { digest, ...data } = bundle;
  if (data.version !== "forma-experiment/v1" || contentDigest(data) !== digest)
    fail("Invalid experiment version or digest");
  const fresh = await runExperiment(data.source);
  if (fresh.digest !== digest) fail("Experiment evidence differed on replay");
  return fresh;
}
