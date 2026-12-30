import { Effect } from "effect";
import { typecheck, type Diagnostic } from "@forma-language/core/engine";
import {
  generateCheckedBloodModule,
  generateEffectProgram,
  generateMechanicsEffectTypeScriptModule,
  mechanicsPackageableDeclarations,
} from "@forma-language/core/mechanics";
import { parseManyToSExpr } from "@forma-language/core/reader";
import { encodePreludeDemo } from "./lib/preludeShare";
import { accountSource, librarySource, payrollSource } from "./homePageSources";
import { schemaDeclarationsJson } from "./pipelines/canonicalIr";
import {
  contractSource,
  defineEntityDescriptor,
  entitySchemaSource,
  undeclaredCapabilitySource,
} from "./pipelines/sources";

/** Directory, relative to the repository root, that the docs homepage imports. */
export const homeSnippetDir = "docs/snippets/home";

/**
 * Every code sample on the docs homepage, keyed by file name. Each one is a
 * checked-in source or real engine output, so the homepage cannot drift from
 * what the compiler does. Regenerate with
 * `pnpm --filter @forma-language/website snippets:home`.
 */
export function homeSnippets(): Record<string, string> {
  const shift = `(type Shift {:hours Int :approved Bool})

(: payable-hours (-> Shift Int))
(define payable-hours [shift]
  (if (get shift :approved)
    (get shift :hours)
    0))
`;
  const generated = generateEffectProgram(shift);
  if (!generated.program || !generated.code) throw new Error(JSON.stringify(generated.diagnostics));
  const payrollGenerated = generateEffectProgram(payrollSource);
  if (!payrollGenerated.program || !payrollGenerated.code) {
    throw new Error(JSON.stringify(payrollGenerated.diagnostics));
  }
  return {
    "shift.lisp": shift,
    "shift.ts": generated.code,
    "shift.blood": generateCheckedBloodModule(generated.program),
    "library.lisp": `${librarySource}\n`,
    "account.lisp": `${accountSource}\n`,
    "payroll.lisp": `${payrollSource}\n`,
    "payroll.ts": payrollGenerated.code,
    "library-experiment.json": `${JSON.stringify(libraryExperiment(), null, 2)}\n`,
    "entities.lisp": entitySchemaSource,
    "entities.ir.json": schemaDeclarationsJson(),
    "define-entity.lisp": `${defineEntityDescriptor}\n`,
    "log.lisp": `${contractSource}\n`,
    "log.type.txt": `${inferredContract(contractSource)}\n`,
    "log.ts": effectTypeScript(contractSource, "log.lisp"),
    "log-undeclared.lisp": `${undeclaredCapabilitySource}\n`,
    "log-undeclared.diagnostic.json": `${JSON.stringify(
      typecheckDiagnostic(undeclaredCapabilitySource, "log.lisp"),
      null,
      2,
    )}\n`,
  };
}

/** The homepage's library and account as playground links: a full page, and the embedded editor. */
function libraryExperiment() {
  const demo = encodePreludeDemo({
    title: "A compliance library and an account",
    prelude: librarySource,
    source: accountSource,
  });
  return {
    prelude: librarySource,
    source: accountSource,
    href: `/playground/custom${demo}`,
    embedHref: `/playground/embed/custom${demo}`,
  };
}

/** 1-based inclusive line range covered by a diagnostic span. */
export function spanLines(source: string, diagnostic: Diagnostic): readonly [number, number] {
  const lineAt = (offset: number) => source.slice(0, offset).split("\n").length;
  const span = diagnostic.span!;
  return [lineAt(span.startOffset), lineAt(Math.max(span.startOffset, span.endOffset - 1))];
}

export function typecheckDiagnostic(source: string, sourceId: string): Diagnostic {
  const result = typecheck({ sourceId, source });
  const [diagnostic] = result.diagnostics;
  if (!diagnostic) throw new Error(`${sourceId} typechecked without diagnostics`);
  return diagnostic;
}

function inferredContract(source: string): string {
  const result = typecheck({ sourceId: "log.lisp", source });
  if (result.diagnostics.length > 0 || !result.display) {
    throw new Error(`log.lisp failed to typecheck: ${JSON.stringify(result.diagnostics)}`);
  }
  return result.display;
}

function effectTypeScript(source: string, sourceId: string): string {
  const forms = Effect.runSync(parseManyToSExpr(source));
  const result = mechanicsPackageableDeclarations(forms, sourceId);
  if (!result.ok) {
    throw new Error(`${sourceId} did not project: ${JSON.stringify(result.diagnostics)}`);
  }
  return generateMechanicsEffectTypeScriptModule(result.declarations).code;
}

export { elmPageSnippets, elmSnippetDir } from "./elmPageSnippets";
export { emailPageSnippets, emailSnippetDir } from "./emailPageSnippets";
