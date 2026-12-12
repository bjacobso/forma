import { defaultBuiltins } from "../builtins/index.js";
import { bootstrapFromSources, type BootstrapOptions } from "../descriptor/bootstrap.js";
import { checkDescriptors } from "../descriptor/check-descriptors.js";
import { elaborateProgram, ElaborationFailure, type ProgramSource } from "../descriptor/elaborate.js";
import { extractFormRejects } from "../descriptor/parse-descriptor.js";
import { diagnosticCatalog, type DiagnosticCatalog } from "../diagnostic/catalog.js";
import { diagnosticFromUnknown, type Diagnostic } from "../diagnostic/diagnostic.js";
import { parse, toSExprMany } from "../reader/index.js";
import { headSym, type SExpr } from "../reader/types.js";
import { Env } from "../Env.js";
import { validatePreludeMetacheck } from "../engine/session-validation.js";

export interface CheckPreludeOptions extends BootstrapOptions {
  /** Dependencies are bootstrapped but their documentation is not checked. */
  readonly dependencies?: readonly ProgramSource[];
  readonly catalog?: DiagnosticCatalog;
}

export interface CheckPreludeResult {
  readonly ok: boolean;
  readonly diagnostics: readonly Diagnostic[];
  readonly forms: number;
  readonly examples: number;
  readonly rejects: number;
  /** Deterministic reference Markdown for the consumer's forms. */
  readonly reference: string;
}

const SHADOWABLE_BUILTINS: ReadonlySet<string> = new Set([
  ...Object.keys(defaultBuiltins).filter((name) => !name.startsWith("__")),
  "type",
]);

function formPatternSlots(signature: SExpr | undefined): readonly Extract<SExpr, { _tag: "Sym" }>[] {
  if (signature?._tag !== "List") return [];
  const slots: Extract<SExpr, { _tag: "Sym" }>[] = [];
  for (const item of signature.items.slice(1)) {
    if (item._tag === "Sym" && item.name !== "...") {
      slots.push(item);
    } else if (item._tag === "Map") {
      for (const [k, v] of item.pairs) {
        if (k._tag === "Sym" && k.name === ":keys" && v._tag === "Vector") {
          for (const key of v.items) {
            if (key._tag === "Sym") slots.push(key);
          }
        }
      }
    }
  }
  return slots;
}

/** Check a consumer prelude without repository scripts or filesystem access.
 * Literal :code fields and diagnostics actually emitted by examples must be
 * registered. Dynamically constructed codes need consumer tests as well.
 */
export function checkPrelude(sources: readonly ProgramSource[], options: CheckPreludeOptions = {}): CheckPreludeResult {
  const inputs = [...options.dependencies ?? [], ...sources];
  const diagnostics: Diagnostic[] = [...checkDescriptors(inputs)];
  const catalog = options.catalog ?? diagnosticCatalog;
  let forms = 0, examples = 0, rejects = 0;
  const reference = ["# Prelude reference", ""];
  const result = (): CheckPreludeResult => ({ok:!diagnostics.some(d => d.severity === "error"),diagnostics,forms,examples,rejects,reference:reference.join("\n")});
  if (diagnostics.some(d => d.severity === "error")) return result();
  try {
    const prelude = bootstrapFromSources(inputs, options);
    diagnostics.push(...validatePreludeMetacheck(Env.empty(),inputs,prelude));
    if (diagnostics.some(d => d.severity === "error")) return result();
    for (const {sourceId, source} of sources) {
      const expressions = toSExprMany(parse(source).redTree, sourceId);
      const report = (expr: SExpr, code: string, message: string) => diagnostics.push({code,severity:"error",message,span:{sourceId,startOffset:expr.loc.start,endOffset:expr.loc.end}});
      const coverage = (expr: SExpr): void => {
        if (expr._tag === "Map") {
          for (const [key,value] of expr.pairs) {
            if (key._tag === "Sym" && key.name === ":code" && value._tag === "Str" && !catalog.get(value.value))
              report(value,"prelude/diagnostic-coverage",`Register diagnostic ${value.value} in the consumer catalog.`);
            coverage(key); coverage(value);
          }
        } else if ("items" in expr) for (const item of expr.items) coverage(item);
      };
      for (const expr of expressions) {
        coverage(expr);
        if (expr._tag !== "List" || !["form","__form-descriptor"].includes(headSym(expr) ?? "")) continue;
        const signature = expr.items[1];
        const name = signature?._tag === "List" ? signature.items[0] : signature;
        const descriptor = name?._tag === "Sym" ? prelude.descriptions.get(name.name) : undefined;
        if (!descriptor) continue;
        forms++;
        if (!descriptor.doc?.trim()) report(expr,"prelude/docstring",`Form ${descriptor.name} needs a nonempty docstring.`);
        if (!descriptor.examples?.length) report(expr,"prelude/examples",`Form ${descriptor.name} needs at least one :examples entry.`);
        for (const slot of formPatternSlots(signature)) {
          if (SHADOWABLE_BUILTINS.has(slot.name)) {
            diagnostics.push({
              code: "prelude/shadowed-builtin",
              severity: "warning",
              message: `Form ${descriptor.name} slot '${slot.name}' shadows core builtin '${slot.name}'; an omitted optional slot will bind nil and shadow '${slot.name}' inside :check and projection hooks.`,
              span: {
                sourceId,
                startOffset: slot.loc.start,
                endOffset: slot.loc.end,
                startLine: slot.loc.line,
                startColumn: slot.loc.col,
              },
            });
          }
        }
        reference.push(`## ${descriptor.name}`, "", descriptor.doc ?? "", "");
        for (const [index,example] of (descriptor.examples ?? []).entries()) {
          examples++;
          const checked = elaborateProgram(example,{prelude,sourceId:`${sourceId}#${descriptor.name}-example-${index + 1}`});
          diagnostics.push(...checked.diagnostics);
          for (const diagnostic of checked.diagnostics) if (!catalog.get(diagnostic.code))
            report(expr,"prelude/diagnostic-coverage",`Register diagnostic ${diagnostic.code} emitted by example ${index + 1}.`);
          // A longer fence preserves examples containing Markdown backticks.
          const fence = "`".repeat(Math.max(3, ...[...example.matchAll(/`+/g)].map(m => m[0].length + 1)));
          reference.push(`${fence}forma`, example, fence, "");
        }
        for (const [index, reject] of extractFormRejects(descriptor).entries()) {
          rejects++;
          const checked = elaborateProgram(reject.source, {
            prelude,
            sourceId: `${sourceId}#${descriptor.name}-reject-${index + 1}`,
          });
          const errors = checked.diagnostics.filter(d => d.severity === "error");
          if (checked.ok || errors.length === 0) {
            report(
              expr,
              "prelude/reject-unexpected-pass",
              `Form ${descriptor.name} :rejects entry ${index + 1} unexpectedly succeeded; expected error ${reject.expectedCode}.`,
            );
          } else if (!errors.some(d => d.code === reject.expectedCode)) {
            const actualCodes = [...new Set(errors.map(d => d.code))].join(", ");
            report(
              expr,
              "prelude/reject-wrong-code",
              `Form ${descriptor.name} :rejects entry ${index + 1} failed with [${actualCodes}]; expected error ${reject.expectedCode}.`,
            );
          }
        }
      }
    }
  } catch (error) {
    diagnostics.push(...error instanceof ElaborationFailure ? error.diagnostics : [diagnosticFromUnknown(error,"elaborate",sources[0]?.sourceId ?? "prelude")]);
  }
  return result();
}
