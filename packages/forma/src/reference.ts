import { FormDescriptorRegistry, formShape } from "@forma-language/core/descriptor";
import { authorNames, builtinDiagnosticCatalog } from "@forma-language/core/diagnostic";
import { printSExpr } from "@forma-language/core/evaluator";
import { descriptionMarkdown, type Language, type LanguageBatchSource } from "@forma-language/host";
import { createWorkspace } from "./workspace.js";

export interface AuthoringExample {
  readonly sources: readonly LanguageBatchSource[];
  readonly expectedCode?: string;
}

type Description = ReturnType<Language["describe"]>;
export interface AuthoringReference extends Omit<Description, "forms"> {
  readonly forms: readonly (Description["forms"][number] & {
    readonly syntax: string;
    readonly parameters: readonly { name: string; type: string; required: boolean; children: readonly string[] }[];
    readonly hooks: readonly string[];
    readonly fixtures: readonly AuthoringExample[];
  })[];
  readonly context: string;
  readonly markdown: string;
  readonly catalog: readonly (typeof builtinDiagnosticCatalog[number] | NonNullable<Description["diagnosticCatalog"]>[number])[];
}

export function authoringReference(language: Language): AuthoringReference {
  const description = language.describe();
  const registry = new FormDescriptorRegistry();
  for (const descriptor of language.formDescriptors?.() ?? []) registry.register(descriptor);
  const forms = description.forms.map(form => {
    const descriptor = registry.get(form.name);
    const spec = descriptor?.surface;
    const parameters = [...(spec?.holes ?? [])].map(([name, type]) => ({
      name, type: authorNames(printSExpr(type)),
      required: !(type._tag === "List" && type.items[0]?._tag === "Sym" && type.items[0].name === "Optional"),
      children: registry.getChildForms(form.name, name).map(child => child.name),
    }));
    const syntax = spec ? formShape(form.name, spec) : form.name;
    const hooks = [":check", ":scope", ":type", ":ir-check"].filter(key => spec?.options.has(key));
    const fixtures: AuthoringExample[] = [
      ...form.examples.map(source => ({ sources: [{ path: "example.lisp", source }] })),
      ...(descriptor?.rejects ?? []).map(({ source, expectedCode }) => ({
        sources: [{ path: "reject.lisp", source }], expectedCode,
      })),
    ];
    return { ...form, syntax, parameters, hooks, fixtures };
  });
  const signatures = forms.map(f => [f.syntax, ...f.parameters.map(p => p.name + " " + p.type)].join(" · "));
  return {
    ...description, forms, context: signatures.join("\n"),
    catalog: [...builtinDiagnosticCatalog, ...(description.diagnosticCatalog ?? [])],
    markdown: descriptionMarkdown(description) + "\n\n## Signatures\n\n" +
      signatures.map(signature => "- `" + signature + "`").join("\n") + "\n",
  };
}

export async function checkAuthoringExample(language: Language, example: AuthoringExample) {
  const workspace = await createWorkspace(language, { sources: example.sources });
  const snapshot = await workspace.check();
  const errors = snapshot.diagnostics.filter(d => d.severity === "error");
  const passed = example.expectedCode === undefined ? snapshot.ok && !errors.length :
    !snapshot.ok && errors.length === 1 && errors[0]!.code === example.expectedCode;
  return { passed, snapshot };
}
