import { createRepl as baseRepl, type ReplOptions, type ReplCommands } from "@forma-language/host/repl";
import { createSemanticReplState, isSemanticReplCommand, renderSemanticReplResult, runSemanticReplCommand, type SemanticReplResult } from "./semantic/repl-commands.js";
import { runExperiment, replayExperiment, verifyWindow } from "./experiment.js";
import { checkpoint, restoreCheckpoint } from "./checkpoint.js";
import { SemanticJsonAbi } from "./json-abi.js";

const workflowCommands = new Set(["verify", "experiment", "checkpoint", "restore"]);

export const semanticCommandDocs: ReplCommands["docs"] = [
  {
    name: ":checkpoint", signature: ":checkpoint",
    summary: "Export standalone revision aliases and sources as portable JSON. Includes source text.",
    example: ":checkpoint",
  },
  {
    name: ":restore", signature: ":restore <checkpoint-json>",
    summary: "Rebuild revision aliases in an empty registry and check graph and profile digests.",
    example: ":restore <checkpoint-json>",
  },
  {
    name: ":verify", signature: ":verify <revision> <min> <max> <laws>",
    summary: "Check prove/solve forms on a pinned module with a bounded finite solver.",
    example: ":verify base 0 10 (prove positive :vars {:x Int} :holds (> (inc x) 0))",
  },
  {
    name: ":experiment", signature: ":experiment <let-expression or JSON bundle>",
    summary: "Run isolated pin/try bindings and compare, distinguish or verify. Resubmit the returned JSON to replay.",
    example: ':experiment (let [a (pin "(define f [x] (+ x 1)) (export f)")] [(compare a a "f" [[1]])])',
  },
  {
    name: ":pin",
    signature: ":pin [--json] [--as <alias>] [entryModuleId] [source | JSON]",
    summary: "Pins the current pure session sources or an explicit module graph as an immutable session-local revision handle (auto-aliased r1, r2, ... unless --as is given).",
    options: {
      "--as": "session-local alias for the pinned revision (e.g. base)",
      "--label": "optional metadata label attached to the revision",
      "--json": "output the raw host SemanticPinResult JSON payload",
    },
    example: ':pin --as base {"entryModuleId": "observe.lisp", "modules": [{"sourceId": "policy.lisp", "source": "..."}, {"sourceId": "observe.lisp", "source": "..."}]}',
  },
  {
    name: ":inspect",
    signature: ":inspect [--json] [--module <moduleId>] [--max-bytes <n>] <rev> [symbol]",
    summary: "Inspects definitions, type signatures, direct dependents, author spans, and available evidence in a pinned revision without mutating the live session.",
    options: {
      "--module": "filter or disambiguate definitions by logical module ID",
      "--max-bytes": "byte budget cap for bounded reflection output",
      "--json": "output the raw host SemanticInspectResult JSON payload",
    },
    example: ":inspect base required-approvals",
  },
  {
    name: ":try",
    signature: ":try [--json] [--as <alias>] [--expect-digest <digest>] <baseRev> <moduleId> <newSource>",
    summary: "Creates an isolated immutable candidate revision from a pinned base by replacing a module's source (multiline supported) or applying a JSON edit batch. Invalid edits fail closed without mutating the base or live session.",
    options: {
      "--as": "session-local alias for the new candidate (e.g. cand-a)",
      "--expect-digest": "fail closed with semantic/stale-revision unless base module digest matches",
      "--label": "optional metadata label attached to the candidate",
      "--json": "output the raw host SemanticTryResult JSON payload",
    },
    example: ":try --as cand-a base policy.lisp\n(export required-approvals)\n...",
  },
  {
    name: ":compare",
    signature: ":compare [--json] [--max-witnesses <n>] [--steps <n>] [--timeout-ms <n>] <leftRev> <rightRev> <moduleId#exportName> <casesJson>",
    summary: "Compares two pinned revisions on a pure exported observation over typed cases using checked evaluation with zero host capabilities (never invokes the Effect runner).",
    options: {
      "--max-witnesses": "maximum witness rows included in the preview (does not lower changed count)",
      "--steps": "per-case VM step cap",
      "--timeout-ms": "per-case wall-clock timeout in milliseconds",
      "--json": "output the raw host SemanticCompareOpResult JSON payload",
    },
    example: ':compare base cand-a observe.lisp#observe-alice-sample [{"id":"meals:7501","args":[{"kind":"int","value":7501},{"kind":"string","value":"meals"}]}]',
  },
  {
    name: ":distinguish",
    signature: ':distinguish [--json] [--max-witnesses <n>] [--steps <n>] [--timeout-ms <n>] {"left": "<rev>", "right": "<rev>", "observation": "<moduleId#exportName>", "argDomains": [...]}',
    summary: "Searches a bounded, AST-boundary-guided input space to discover a distinguishing witness between two pinned revisions and shrinks it only while replay confirms the difference persists.",
    options: {
      "--max-witnesses": "maximum witness rows included in the preview",
      "--steps": "per-case VM step cap",
      "--timeout-ms": "per-case wall-clock timeout in milliseconds",
      "--json": "output the raw host SemanticDistinguishOpResult JSON payload (unpaginated)",
    },
    example: ':distinguish --json {"left":"cand-a","right":"cand-b","observation":"observe.lisp#observe-alice-sample","argDomains":[{"kind":"int","min":0},{"kind":"finite","values":[{"kind":"string","value":"meals"}]}]}',
  },
  {
    name: ":propose",
    signature: ':propose [--json] {"base": "<rev>", "candidate": "<rev>", "evidence": "<comparisonDigest>"}  OR  :propose [--json] {"base": "<rev>", "candidate": "<rev>", "validateProposal": {...}}',
    summary: "Builds or revalidates a strictly export-only (zero writes) review proposal tying pinned base/candidate revisions, comparison evidence, and transitive dependencies together, rejecting stale heads and silent requirement rewrites.",
    options: {
      "--json": "output the raw host SemanticProposeOpResult JSON payload (unpaginated)",
    },
    example: ':propose --json {"base":"base","candidate":"cand-a","evidence":"cmp:v1:..."}',
  },
  {
    name: ":discard",
    signature: ":discard [--json] <rev>",
    summary: "Releases a pinned revision from the session's revision registry and removes its session-local alias.",
    options: {
      "--json": "output the raw host SemanticDiscardResult JSON payload",
    },
    example: ":discard cand-a",
  },
];

export function semanticCommands(abi: SemanticJsonAbi): ReplCommands {
  return {
    help: `Semantic revisions & behavioral comparison (pure, isolated, zero capabilities):
  :checkpoint / :restore <JSON>    Save or rebuild standalone revision aliases.
  :verify <rev> <min> <max> <laws>   Finite prove/solve on a pinned module.
  :experiment <let-expression or JSON bundle>   Compose observations or replay.
  :pin [--as <name>] [entry] [src | JSON]
                         Pin current session or explicit module graph as an immutable
                         revision (auto-aliased r1, r2, ... unless --as is given).
  :inspect <rev> [sym]   Inspect definitions, signatures, dependents, spans and evidence
                         in a pinned revision.
  :try [--as <name>] <base> <module> <src>
                         Create an isolated candidate revision from a pinned base
                         (or pass JSON {"base":...,"edits":[...]}).
  :compare <left> <right> <module#export> <casesJson>
                         Compare two pinned revisions on typed cases via pure checked
                         evaluation (never invokes the Effect runner).
  :distinguish [--json] <json-spec>
                         Discover a bounded, replay-shrunk distinguishing witness
                         between two pinned revisions over typed argument domains.
  :propose [--json] <json-spec>
                         Export or revalidate a strictly read-only (zero writes)
                         review proposal for a pinned base/candidate pair.
  :discard <rev>         Release a pinned revision and its session-local alias.
  (:verify, :experiment, :checkpoint and :restore emit JSON. Other revision commands accept --json.)`,
    docs: semanticCommandDocs,
    create() {
      const semantic = createSemanticReplState();
      async function workflow(sessionId: string, name: string, rest: string) {
        try {
          const input = rest.trim();
          if (input.length > 132000) throw new Error("Workflow input too large");
          if (name === "checkpoint") {
            if (input) throw new Error("Usage: :checkpoint");
            return {
              ok: true,
              kind: name,
              payload: checkpoint(abi.host, sessionId, semantic),
              diagnostics: [],
            };
          }
          if (name === "restore") {
            const payload = await restoreCheckpoint(abi.host, sessionId, semantic, JSON.parse(input));
            return { ok: true, kind: name, payload, diagnostics: [] };
          }
          if (name === "experiment") {
            const payload = input.startsWith("{")
              ? await replayExperiment(JSON.parse(input))
              : await runExperiment(input);
            return { ok: true, kind: "experiment", payload, diagnostics: [] };
          }
          const match = /^(\S+)\s+(-?\d+)\s+(-?\d+)\s+([\s\S]+)$/.exec(input);
          if (!match) throw new Error("Usage: :verify revision min max laws");
          const revision = semantic.resolve(match[1]!);
          if (!revision) throw new Error("Unknown revision alias");
          const payload = await verifyWindow(
            abi.host,
            sessionId,
            revision,
            match[4]!,
            Number(match[2]),
            Number(match[3]),
            abi.verificationBackends,
          );
          return { ok: true, kind: "verify", payload, diagnostics: [] };
        } catch (error) {
          return {
            ok: false,
            kind: name,
            diagnostics: [
              { code: "semantic/invalid-request", severity: "error" as const, message: String(error) },
            ],
          };
        }
      }
      return {
        clear: () => semantic.clear(),
        run: ({ sessionId, history }, name, rest) =>
          workflowCommands.has(name)
            ? workflow(sessionId, name, rest)
            : isSemanticReplCommand(name)
              ? runSemanticReplCommand({ sessionId, history, semantic, host: abi.host }, name, rest)
              : undefined,
      };
    },
    render: (result) =>
      workflowCommands.has(String(result.kind))
        ? JSON.stringify(result.payload)
        : String(result.kind).startsWith("semantic-")
          ? renderSemanticReplResult(result as SemanticReplResult)
          : undefined,
  };
}

export function createSemanticRepl(abi = new SemanticJsonAbi(), options: ReplOptions = {}) {
  return baseRepl(abi, { ...options, commands: semanticCommands(abi) });
}
