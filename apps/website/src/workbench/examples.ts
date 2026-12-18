import { elmCommandSource, elmCommandBrokenSource } from "../elmPageSources";
import { warmupLaneTypoSource, warmupSource } from "../emailPageSources";
import { ordersSource, ordersUndeclaredSource, strictSource } from "../effectPageSources";
import { contractSource, undeclaredCapabilitySource } from "../pipelines/sources";
import { getPipeline } from "../pipelines";
import { payrollSource, payrollUndeclaredSource } from "../homePageSources";
import type { EngineDialect, EnginePassName } from "../engine/protocol";

export interface WorkbenchExample {
  id: string;
  title: string;
  file: string;
  source: string;
  broken: string;
  prompt: string;
  dialect?: EngineDialect;
  passes: readonly EnginePassName[];
}

export const workbenchExamples: readonly WorkbenchExample[] = [
  { id: "elm-command", title: "Elm command recovery", file: "counter-command.lisp", source: elmCommandSource,
    broken: elmCommandBrokenSource, prompt: "Remove command recovery. load-message promises no typed failures, but fetch-count can still fail. Restore the mapping to LoadFailed.",
    dialect: "effect", passes: ["parse", "typecheck"] },
  { id: "email-rule", title: "Email rule lanes", file: "warmup.lisp", source: warmupSource,
    broken: warmupLaneTypoSource, prompt: "Misspell the Gmail lane. The rule's lanes become a closed type, so the typo is rejected before anything sends. Restore \"gmail\".",
    dialect: "email", passes: ["parse", "typecheck"] },
  { id: "contracts", title: "Effect contracts", file: "log.lisp", source: contractSource,
    broken: undeclaredCapabilitySource, prompt: "Remove Console.print from the signature. The body still needs it.",
    dialect: "effect", passes: ["parse", "typecheck"] },
  { id: "payroll", title: "Payroll release", file: "payroll.lisp", source: payrollSource,
    broken: payrollUndeclaredSource, prompt: "Remove Payroll.enroll from the signature. The checker points at the call that still needs it.",
    dialect: "effect", passes: ["parse", "typecheck"] },
  { id: "orders", title: "Order payments", file: "orders.lisp", source: ordersSource,
    broken: ordersUndeclaredSource, prompt: "Remove PaymentDeclined from the signature. Watch the compiler find the call that can fail.",
    dialect: "effect", passes: ["parse", "typecheck"] },
  { id: "inference", title: "Type inference", file: "price.lisp",
    source: '(fn [order]\n  (+ (get order :subtotal) (get order :tax)))',
    broken: '(fn [order]\n  (+ (get order :subtotal) "oops"))',
    prompt: 'Replace a numeric field with "oops". Inference follows the body.', passes: ["parse", "expand", "typecheck"] },
  { id: "macros", title: "Macros", file: "grades.lisp", source: getPipeline("full-pipeline").source,
    broken: getPipeline("full-pipeline").source.replace('(>= score 90)', '(>= score "90")'),
    prompt: "Alt-click the cond form: the inspector steps through its expansion into the core.",
    passes: ["parse", "expand", "typecheck", "evaluate"] },
  { id: "strict", title: "Stricter checks", file: "strict.lisp", source: strictSource,
    broken: strictSource, prompt: "Four mistakes: reference equality, object interpolation, fractional Int, and truthiness. Hover an underline to read it.",
    dialect: "effect", passes: ["parse", "typecheck"] },
];

/** A small authored edit: delete the differing text, pause on diagnostics, type the repair. */
export function typingEdit(valid: string, broken: string) {
  let from = 0;
  while (from < valid.length && from < broken.length && valid[from] === broken[from]) from++;
  let suffix = 0;
  while (suffix < valid.length - from && suffix < broken.length - from && valid[valid.length - suffix - 1] === broken[broken.length - suffix - 1]) suffix++;
  return { from, validEnd: valid.length - suffix, brokenEnd: broken.length - suffix,
    prefix: valid.slice(0, from), suffix: suffix ? valid.slice(-suffix) : "",
    repair: valid.slice(from, valid.length - suffix), mistake: broken.slice(from, broken.length - suffix) };
}
