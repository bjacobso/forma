import { describe, expect, test } from "vitest";
import ts from "typescript";
import { resolve } from "node:path";
import { bootstrapFromSources } from "../src/descriptor/bootstrap.js";
import { generateFormBuilders } from "../src/descriptor/form-builders.js";

function typecheckTypeScript(source: string, fileName = "test/__form_builders_check__.ts"): readonly string[] {
  const file = resolve(fileName);
  const host = ts.createCompilerHost({});
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (path, version, onError, create) =>
    path === file
      ? ts.createSourceFile(path, source, version, true)
      : getSourceFile(path, version, onError, create);
  const program = ts.createProgram(
    [file],
    {
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      types: [],
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
    },
    host,
  );
  return ts
    .getPreEmitDiagnostics(program)
    .map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
}

function executeGeneratedModule<T>(tsCode: string, exportNames: readonly string[]): T {
  const transpiled = ts.transpileModule(tsCode, {
    compilerOptions: {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.CommonJS,
    },
  });
  const exportsObj: Record<string, unknown> = {};
  const fn = new Function("exports", transpiled.outputText);
  fn(exportsObj);
  const result: Record<string, unknown> = {};
  for (const name of exportNames) {
    result[name] = exportsObj[name];
  }
  return result as T;
}

describe("generateFormBuilders", () => {
  describe("default emit mode backwards compatibility", () => {
    test("rejects forms missing :emit hook", () => {
      const prelude = bootstrapFromSources(
        "",
        `(type ItemIR {:kind "Item" :name Symbol})
         (form (item name) :types {:name (Declares ItemDecl)} :ir ItemIR
           {:kind "Item" :name name})`,
      );
      expect(() =>
        generateFormBuilders({
          descriptors: prelude.descriptions.list(),
          forms: ["item"],
          imports: [],
        }),
      ).toThrow("needs a projection and :emit hook");
    });

    test.each([
      [":check", ":check (fn [holes] [])"],
      [":scope", ":scope {:name (fn [holes] {})}"],
      ["computed :type", ":type (fn [holes] String)"],
    ])("rejects %s when allowCheckedForms is not set", (_label, hook) => {
      const prelude = bootstrapFromSources(
        "",
        `(type ItemIR {:kind "Item" :name Symbol})
         (form (item name) :types {:name (Declares ItemDecl)} :ir ItemIR
           ${hook}
           :emit (fn [ir] \`(Native.item ~(get ir :name)))
           {:kind "Item" :name name})`,
      );
      expect(() =>
        generateFormBuilders({
          descriptors: prelude.descriptions.list(),
          forms: ["item"],
          imports: [],
        }),
      ).toThrow("executable checks, scopes, or a computed type");
    });

    test("preserves exact emit-mode output for declarative forms without JSDoc changes", () => {
      const prelude = bootstrapFromSources(
        "",
        `(type ItemIR {:kind "Item" :name Symbol})
         (form (item name)
           "A documented declarative item."
           :types {:name (Declares ItemDecl)} :ir ItemIR
           :emit (fn [ir] \`(Native.item ~(get ir :name)))
           {:kind "Item" :name name})`,
      );
      const { code } = generateFormBuilders({
        descriptors: prelude.descriptions.list(),
        forms: ["item"],
        imports: [],
      });
      expect(code).not.toContain("/**");
      expect(code).toContain("export type ItemIR =");
      expect(code).toContain("export const Item = {");
      expect(code).toContain("value: Native.item(name)");
    });
  });

  describe("allowCheckedForms in emit mode", () => {
    test("allows :check, :scope, and computed :type and emits JSDoc validation notes", () => {
      const prelude = bootstrapFromSources(
        "",
        `
        (type RuleIR {:kind "Rule" :name Symbol :pattern String})
        (form (rule name pattern)
          "A checked rule."
          :types {:name (Declares RuleDecl) :pattern String}
          :ir RuleIR
          :check (fn [{:keys [pattern]}] [])
          :scope {:pattern (fn [{:keys [name]}] {})}
          :type (fn [{:keys [name]}] String)
          :emit (fn [ir] \`(Native.rule ~(get ir :name) ~(get ir :pattern)))
          {:kind "Rule" :name name :pattern pattern})
        `,
      );
      const { code } = generateFormBuilders({
        descriptors: prelude.descriptions.list(),
        forms: ["rule"],
        imports: [],
        allowCheckedForms: true,
      });

      expect(code).toContain("@remarks Prelude validation hooks apply at elaboration time: :check, :scope (pattern), computed :type.");
      expect(code).toContain("export const Rule = {");
      expect(code).toContain("value: Native.rule(name, pattern)");

      const diagnostics = typecheckTypeScript(
        `const Native = { rule: (name: string, pattern: string) => ({ name, pattern }) };\n${code}\nconst r = Rule.make("email", "^.+@.+$"); const n: "email" = r.ir.name;`,
      );
      expect(diagnostics).toEqual([]);
    });
  });

  describe('mode: "ir" on a real-world prelude without :emit', () => {
    const onboardingPreludeSource = `
      (type AccountIR
        {:kind "Account" :name Symbol :tier String :region (Option String)})
      (type PolicyIR
        {:kind "Policy" :name Symbol :account Symbol :description (Option String)})
      (type FieldIR
        {:kind "Field" :name Symbol :fieldType String :label (Option String) :required Bool})
      (type SectionIR
        {:kind "Section" :name Symbol :fields (List FieldIR)})
      (type OnboardingFormIR
        {:kind "OnboardingForm" :name Symbol :sections (List SectionIR)})
      (type ChecklistIR
        {:kind "Checklist" :name Symbol :title (Option String) :items (List FieldIR)})

      (define make-policy-ir [name account description]
        {:kind "Policy" :name name :account account :description description})

      (form (account name {:keys [tier region]})
        "Declares an onboarded tenant account."
        :types {:name (Declares AccountDecl)
                :tier (Union :free :pro :enterprise)
                :region (Option String)}
        :ir AccountIR
        :check (fn [{:keys [name]}] [])
        {:kind "Account" :name name :tier tier :region region})

      (form (policy name account {:keys [description]})
        "Defines an access policy scoped to a declared account."
        :types {:name (Declares PolicyDecl)
                :account (Refers AccountDecl)
                :description (Option String)}
        :ir PolicyIR
        :scope {:account (fn [{:keys [name]}] {})}
        :type (fn [{:keys [name]}] String)
        (make-policy-ir name account description))

      (form (field name field-type {:keys [label required]})
        "Declares a typed form field with an optional label and required flag."
        :types {:name (Declares FieldDecl)
                :field-type (Union :text :email :number :date)
                :label (Option String)
                :required (Option Bool)}
        :ir FieldIR
        :check (fn [{:keys [name]}] [])
        {:kind "Field"
         :name name
         :fieldType field-type
         :label label
         :required (or required false)})

      (form (section name field ...)
        "Groups form fields into a named section."
        :types {:name (Declares SectionDecl)
                :field (List field)}
        :ir SectionIR
        :check (fn [{:keys [field]}] [])
        {:kind "Section" :name name :fields field})

      (form (onboarding-form name section ...)
        "Top-level onboarding form composed of sections."
        :types {:name (Declares FormDecl)
                :section (List section)}
        :ir OnboardingFormIR
        {:kind "OnboardingForm" :name name :sections section})

      (form (checklist name {:keys [title]} item ...)
        "A checklist with an optional title and repeated field items."
        :types {:name (Declares ChecklistDecl)
                :title (Option String)
                :item (List field)}
        :ir ChecklistIR
        {:kind "Checklist" :name name :title title :items item})
    `;

    test("generates strictly-typed TypeScript builders with docstrings, validation remarks, and returnTypeOverrides", () => {
      const prelude = bootstrapFromSources("", onboardingPreludeSource);
      const { code } = generateFormBuilders({
        descriptors: prelude.descriptions.list(),
        forms: ["account", "policy", "field", "section", "onboarding-form", "checklist"],
        imports: [
          'export interface PolicyResource { readonly kind: "Policy"; readonly name: string; readonly account: string; readonly description: string | undefined; }',
        ],
        mode: "ir",
        returnTypeOverrides: {
          policy: "PolicyResource",
        },
      });

      // Docstrings and validation-time hook remarks
      expect(code).toContain("Declares an onboarded tenant account.");
      expect(code).toContain("Defines an access policy scoped to a declared account.");
      expect(code).toContain("@remarks Prelude validation hooks apply at elaboration time: :check.");
      expect(code).toContain(
        "@remarks Prelude validation hooks apply at elaboration time: :scope (account), computed :type.",
      );
      expect(code).toContain("export type PolicyIR = PolicyResource;");
      expect(code).toContain("export class SectionBuilder");
      expect(code).toContain("export class OnboardingFormBuilder");

      // Valid consumer code must typecheck with zero diagnostics under strict: true
      const validConsumer = `
        const acct = Account.pro("acme", { region: "us-east" });
        const acctName: "acme" = acct.name;
        const acctTier: "pro" = acct.tier;

        const pol1: PolicyResource = Policy.make("admins", "acme", { description: "Admin access" });
        const pol2: PolicyResource = Policy.make("viewers", { kind: "AccountDecl", name: "acme" } as const);

        const f1 = Field.text("first-name");
        const f2 = Field.email("work-email", { label: "Work Email", required: true });
        const f1Kind: "Field" = f1.kind;
        const f2Type: "email" = f2.fieldType;

        const sec = Section.make("personal").add(f1).add(f2);
        const secRef: { readonly kind: "SectionDecl"; readonly name: "personal" } = sec.reference;

        const form1 = OnboardingForm.make("new-hire").add(sec);
        const form2 = OnboardingForm.make("new-hire-2", [sec.ir]);

        const list1 = Checklist.make("docs", { title: "Required Docs" }, [f1, f2]);
        const list2 = Checklist.make("empty-docs");
      `;
      expect(typecheckTypeScript(`${code}\n${validConsumer}`)).toEqual([]);

      // Invalid Refers kind must fail typecheck
      const badRefDiagnostics = typecheckTypeScript(
        `${code}\nPolicy.make("bad", { kind: "WrongDecl", name: "acme" } as const);`,
      );
      expect(badRefDiagnostics.length).toBeGreaterThan(0);

      // Invalid field type override / bad child must fail typecheck
      const badChildDiagnostics = typecheckTypeScript(
        `${code}\nSection.make("personal").add({ kind: "Wrong", name: "x" });`,
      );
      expect(badChildDiagnostics.length).toBeGreaterThan(0);
    });

    test("executes generated builders at runtime and produces expected IR records", () => {
      const prelude = bootstrapFromSources("", onboardingPreludeSource);
      const { code } = generateFormBuilders({
        descriptors: prelude.descriptions.list(),
        forms: ["account", "policy", "field", "section", "onboarding-form", "checklist"],
        imports: [
          'export interface PolicyResource { readonly kind: "Policy"; readonly name: string; readonly account: string; readonly description: string | undefined; }',
        ],
        mode: "ir",
        returnTypeOverrides: {
          policy: "PolicyResource",
        },
      });

      const mod = executeGeneratedModule<{
        Account: {
          pro: (name: string, opts?: { region?: string }) => unknown;
          free: (name: string) => unknown;
        };
        Policy: {
          make: (
            name: string,
            account: string | { kind: "AccountDecl"; name: string },
            opts?: { description?: string },
          ) => unknown;
        };
        Field: {
          text: (name: string, opts?: { label?: string; required?: boolean }) => unknown;
          email: (name: string, opts?: { label?: string; required?: boolean }) => unknown;
        };
        Section: {
          make: (name: string, children?: unknown[]) => {
            reference: unknown;
            ir: unknown;
            add: (child: unknown) => { ir: unknown; add: (child: unknown) => { ir: unknown } };
          };
        };
        OnboardingForm: {
          make: (name: string, children?: unknown[]) => {
            ir: unknown;
            add: (child: unknown) => { ir: unknown };
          };
        };
        Checklist: {
          make: (name: string, opts?: { title?: string }, items?: unknown[]) => unknown;
        };
      }>(code, ["Account", "Policy", "Field", "Section", "OnboardingForm", "Checklist"]);

      expect(mod.Account.pro("acme", { region: "us-east" })).toEqual({
        kind: "Account",
        name: "acme",
        tier: "pro",
        region: "us-east",
      });
      expect(mod.Account.free("starter")).toEqual({
        kind: "Account",
        name: "starter",
        tier: "free",
        region: undefined,
      });

      expect(mod.Policy.make("admins", "acme", { description: "Admin access" })).toEqual({
        kind: "Policy",
        name: "admins",
        account: "acme",
        description: "Admin access",
      });
      expect(
        mod.Policy.make("viewers", { kind: "AccountDecl", name: "acme" }),
      ).toEqual({
        kind: "Policy",
        name: "viewers",
        account: "acme",
        description: undefined,
      });

      const f1 = mod.Field.text("first-name");
      const f2 = mod.Field.email("work-email", { label: "Work Email", required: true });
      expect(f1).toEqual({
        kind: "Field",
        name: "first-name",
        fieldType: "text",
        label: undefined,
        required: false,
      });
      expect(f2).toEqual({
        kind: "Field",
        name: "work-email",
        fieldType: "email",
        label: "Work Email",
        required: true,
      });

      const sec = mod.Section.make("personal").add(f1).add(f2);
      expect(sec.ir).toEqual({
        kind: "Section",
        name: "personal",
        fields: [f1, f2],
      });

      const form = mod.OnboardingForm.make("new-hire").add(sec);
      expect(form.ir).toEqual({
        kind: "OnboardingForm",
        name: "new-hire",
        sections: [
          {
            kind: "Section",
            name: "personal",
            fields: [f1, f2],
          },
        ],
      });

      expect(mod.Checklist.make("docs", { title: "Required Docs" }, [f1, f2])).toEqual({
        kind: "Checklist",
        name: "docs",
        title: "Required Docs",
        items: [f1, f2],
      });
      expect(mod.Checklist.make("empty-docs")).toEqual({
        kind: "Checklist",
        name: "empty-docs",
        title: undefined,
        items: [],
      });
    });
  });
});
