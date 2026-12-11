import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { Effect } from "effect";

async function loadPackage(specifier, workspaceFallback) {
  try {
    return await import(specifier);
  } catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
    return await import(new URL(workspaceFallback, import.meta.url));
  }
}

const {
  SymbolicPreludeLayer,
  SymbolicPreludeService,
} = await loadPackage(
  "@forma-language/prelude-symbolic",
  "../../packages/prelude-symbolic/dist/index.mjs",
);
const { defaultBuiltins } = await loadPackage(
  "@forma-language/core/builtins",
  "../../packages/core/dist/Builtins.mjs",
);
const { evaluate, makePreludeLayer } = await loadPackage(
  "@forma-language/core/evaluator",
  "../../packages/core/dist/Evaluator.mjs",
);

const policySource = readFileSync(
  new URL("./src/policy.lisp", import.meta.url),
  "utf8",
);

export async function runSymbolicPolicyDemo() {
  // 1. Verify every prove/solve obligation via Effect 4 SymbolicPreludeService.
  const report = await Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        const symbolic = yield* SymbolicPreludeService;
        return yield* symbolic.verifySymbolicProgram(policySource, {
          sourceId: "src/policy.lisp",
        });
      }),
      SymbolicPreludeLayer,
    ),
  );

  // 2. Execute the exact same Forma `can-complete?` policy at runtime.
  const runtimePrelude = makePreludeLayer(defaultBuiltins);
  const runtimeDefs = `
(type Employee {:review-required? Bool :review-done? Bool})
(define can-complete? [emp]
  (or (not emp.review-required?) emp.review-done?))
`;

  const evalCanComplete = (empLiteral) =>
    Effect.runSync(
      Effect.provide(
        evaluate(`${runtimeDefs}\n(can-complete? ${empLiteral})`, {
          builtins: defaultBuiltins,
          stepLimit: 100_000,
          sourceId: "runtime-check.lisp",
        }),
        runtimePrelude,
      ),
    ).value;

  const runtimeChecks = {
    pendingReview: evalCanComplete("{:review-required? true :review-done? false}"),
    completedReview: evalCanComplete("{:review-required? true :review-done? true}"),
    noReviewNeeded: evalCanComplete("{:review-required? false :review-done? false}"),
  };

  return { report, runtimeChecks };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const { report, runtimeChecks } = await runSymbolicPolicyDemo();
  console.log("Symbolic verification ok:", report.ok);
  for (const res of report.results) {
    console.log(
      `  [${res.verdict}] ${res.kind} ${res.name}${res.formatted ? ` -> ${res.formatted}` : ""}`,
    );
  }
  console.log("Runtime checks:", runtimeChecks);
}
