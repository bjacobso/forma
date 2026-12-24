// Public instructions only. Never copy the scoring fixtures into a trial.
const ledgerStarter = {
  ts: `export function transfer(a:number, b:number, n:number, same:boolean, credit:boolean):number {
  if (same || n <= 0 || n > a) return credit ? b : a;
  return credit ? b+n-1 : a-n;
}`,
  clj: `(defn transfer [a b n same credit]
  (if (or same (<= n 0) (> n a)) (if credit b a)
    (if credit (- (+ b n) 1) (- a n))))`,
  lisp: `(signature transfer (-> Int Int Int Bool Bool Int))
(define transfer [a b n same credit]
  (if same (if credit b a)
    (if (<= n 0) (if credit b a)
      (if (> n a) (if credit b a)
        (if credit (- (+ b n) 1) (- a n))))))`,
};
export const tasks = {
  ledger: {
    fn: "transfer",
    starter: ledgerStarter,
    brief: `Repair the supplied transfer function. Keep its name, argument order and types. Inputs are debit and credit balances a and b (0..1000000 cents), amount n (-1000000..1000000), same-account flag and a selector credit. Return the new credit balance when credit is true and new debit balance otherwise. Transfers between distinct accounts with 0 < n <= a must move exactly n cents and conserve the sum. Otherwise both balances are unchanged. Also write answer.json with {"witness":[a,b,n,same]} showing a conservation failure in the original.`,
  },
  expense: {
    fn: "expense",
    signatures: {
      ts: "export function expense(cents:number, category:number, version:number, self:boolean):number",
      clj: "(defn expense [cents category version self] ...)",
      lisp: "(signature expense (-> Int Int Int Bool Int)) (define expense [cents category version self] ...)",
    },
    brief: `Implement expense(cents, category, version, self). Amounts are integer cents 0..1000000. Categories 0..3 are meals, travel, software, equipment. Self approval is always blocked (9). Otherwise above 250000 requires both approvals (3) for all categories. Otherwise only meals require manager (1) when above 7500 for base version 0, above 10000 for A version 1, at or above 10000 for B version 2. Return 0 otherwise.
Cross categories 0..3 with cents [7499,7500,7501,9999,10000,10001,250000,250001] and self=false. Count changed inputs in order base vs A, base vs B, A vs B, base vs base. Also write answer.json with {"counts":[four integers],"witness":[cents,category]} giving an input where A and B disagree. Preserve finance and self-approval behavior.`,
  },
};
export function taskPrompt(task, ext, instructions) {
  const definition = tasks[task];
  const signature = definition.signatures?.[ext] ?? "Repair the starter in place.";
  const language = { ts: "TypeScript", clj: "Clojure", lisp: "Forma" }[ext];
  const tools =
    ext === "ts"
      ? "Test with node and check with ./tsc --strict --noEmit --skipLibCheck policy.ts."
      : ext === "clj"
        ? "Test using clojure -Srepro -M."
        : "Use (if condition then else), prefix comparisons like (> cents 20), true and false. A final expression evaluates a call in a test copy. " +
          instructions;
  return [
    definition.brief,
    language + " file policy." + ext + ". " + signature,
    "Deliver only the pure function with signature where applicable, no imports, namespace or top-level calls. Include answer.json. Test at least two boundaries. Stay in this directory, no network. Use shell only for local file operations and the specified commands. Reply briefly with what you tested.",
    tools,
  ].join("\n");
}

export function guidance(ext, arm) {
  if (ext !== "lisp")
    return "Batch independent probes into one test invocation and avoid repeating identical tests.";
  const batch =
    "Batch independent probes in one final vector like [(f 1) (f 2)]. Avoid repeating identical calls.";
  return (
    batch +
    (arm === "forma-repl"
      ? " Define once, then reuse the same session."
      : " Run already checks before evaluation. Skip a separate check.")
  );
}
