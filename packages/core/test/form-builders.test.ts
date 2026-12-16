import { describe, expect, test } from "vitest";
import ts from "typescript";
import { resolve } from "node:path";
import { bootstrapFromSources } from "../src/descriptor/bootstrap.js";
import {
  FormBuilderCodegenError,
  generateFormBuilders,
  type FormBuilderLoweringAdapter,
} from "../src/descriptor/form-builders.js";
import { generateTypeSchemas } from "../src/descriptor/type-to-schema.js";
import { hashSourceText } from "../src/Source.js";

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

    const makePolicyAdapter: FormBuilderLoweringAdapter = {
      value: ([nameExpr, accountExpr, descExpr], ctx) =>
        `({ "kind": "Policy", "name": ${ctx.lower(nameExpr!)}, "account": ${ctx.lower(accountExpr!)}, "description": ${ctx.lower(descExpr!)} })`,
      type: () => "PolicyResource",
    };

    test("generates strictly-typed TypeScript builders with docstrings, validation remarks, and returnTypeOverrides", () => {
      const prelude = bootstrapFromSources("", onboardingPreludeSource);
      const result = generateFormBuilders({
        descriptors: prelude.descriptions.list(),
        forms: ["account", "policy", "field", "section", "onboarding-form", "checklist"],
        imports: [
          'export interface PolicyResource { readonly kind: "Policy"; readonly name: string; readonly account: string; readonly description: string | undefined; }',
        ],
        mode: "ir",
        returnTypeOverrides: {
          policy: "PolicyResource",
        },
        adapters: {
          "make-policy-ir": makePolicyAdapter,
        },
      });
      const { code } = result;
      expect(result.diagnostics).toEqual([]);
      expect(result.skippedForms).toEqual([]);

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
      const { code, diagnostics } = generateFormBuilders({
        descriptors: prelude.descriptions.list(),
        forms: ["account", "policy", "field", "section", "onboarding-form", "checklist"],
        imports: [
          'export interface PolicyResource { readonly kind: "Policy"; readonly name: string; readonly account: string; readonly description: string | undefined; }',
        ],
        mode: "ir",
        returnTypeOverrides: {
          policy: "PolicyResource",
        },
        adapters: {
          "make-policy-ir": makePolicyAdapter,
        },
      });
      expect(diagnostics).toEqual([]);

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

  describe("unsupported lowering diagnostics and regression fixtures", () => {
    test("declines to emit builders with unsupported helper calls and reports form name + source span", () => {
      const source = `(type RuleIR {:kind "Rule" :key Symbol :rule Json})
(type GoodIR {:kind "Good" :key Symbol})
(form (good key)
  :types {:key (Declares GoodDecl)}
  :ir GoodIR
  {:kind "Good" :key key})
(form (guarded key {:keys [when]})
  :types {:key (Declares RuleDecl) :when Any}
  :ir RuleIR
  {:kind "Rule" :key key :rule (expr->rule when)})
(form (loopy key)
  :types {:key Symbol}
  :ir GoodIR
  (loop [x key] {:kind "Good" :key x}))`;
      const prelude = bootstrapFromSources([{ sourceId: "rules.lisp", source }]);
      const result = generateFormBuilders({
        descriptors: prelude.descriptions.list(),
        forms: ["good", "guarded", "loopy"],
        imports: [],
        mode: "ir",
      });

      expect(result.emittedForms).toEqual(["good"]);
      expect(result.skippedForms).toEqual(["guarded", "loopy"]);
      expect(result.code).toContain("export const Good = {");
      expect(result.code).not.toContain("export const Guarded = {");
      expect(result.code).not.toContain("export const Loopy = {");

      expect(result.diagnostics).toHaveLength(2);
      const [guardedDiag, loopyDiag] = result.diagnostics;
      expect(guardedDiag?.code).toBe("codegen/unsupported-lowering");
      expect(guardedDiag?.message).toContain("guarded");
      expect(guardedDiag?.message).toContain("expr->rule");
      expect(guardedDiag?.span?.sourceId).toBe("rules.lisp");
      expect(guardedDiag?.span?.startLine).toBeGreaterThan(0);

      expect(loopyDiag?.code).toBe("codegen/unsupported-lowering");
      expect(loopyDiag?.message).toContain("loopy");
      expect(loopyDiag?.message).toContain("loop");
      expect(loopyDiag?.span?.sourceId).toBe("rules.lisp");

      expect(() =>
        generateFormBuilders({
          descriptors: prelude.descriptions.list(),
          forms: ["guarded"],
          imports: [],
          mode: "ir",
          throwOnUnsupported: true,
        }),
      ).toThrow(FormBuilderCodegenError);
    });

    test("lowers rows (map over lambda) and box (let binding) regression fixtures accurately", () => {
      const source = `(type Row {:key String})
(type ListIR {:rows (List Row)})
(form (rows key {:keys [names]})
  :types {:key Symbol :names (List Symbol)}
  :ir ListIR
  {:rows (map (fn [n] {:key (str n)}) names)})
(type Box {:item Row})
(form (box key)
  :types {:key Symbol}
  :ir Box
  (let [base {:key (str key)}] {:item base}))`;
      const prelude = bootstrapFromSources([{ sourceId: "demo.lisp", source }]);
      const result = generateFormBuilders({
        descriptors: prelude.descriptions.list(),
        forms: ["rows", "box"],
        imports: [],
        mode: "ir",
      });

      expect(result.diagnostics).toEqual([]);
      expect(result.emittedForms).toEqual(["rows", "box"]);
      expect(result.skippedForms).toEqual([]);

      const tsErrors = typecheckTypeScript(
        `${result.code}\nconst r = Rows.make("demo", { names: ["a"] });\nconst b = Box.make("a");\nconst k: string = b.item.key;`,
      );
      expect(tsErrors).toEqual([]);

      const mod = executeGeneratedModule<{
        Rows: { make: (key: string, opts: { names: readonly string[] }) => unknown };
        Box: { make: (key: string) => unknown };
      }>(result.code, ["Rows", "Box"]);

      expect(mod.Rows.make("demo", { names: ["a"] })).toEqual({
        rows: [{ key: "a" }],
      });
      expect(mod.Box.make("a")).toEqual({
        item: { key: "a" },
      });
    });

    test("lowers assoc and optional branches distinguishing omitted undefined from false", () => {
      const source = `(type SettingIR {:kind "Setting" :key Symbol :enabled (Option Bool) :note (Option String)})
(form (setting key {:keys [enabled note]})
  :types {:key (Declares SettingDecl) :enabled (Option Bool) :note (Option String)}
  :ir SettingIR
  (let [base {:kind "Setting" :key key}
        with-enabled (if (some? enabled) (assoc base :enabled enabled) base)]
    (if (some? note) (assoc with-enabled :note note) with-enabled)))`;
      const prelude = bootstrapFromSources([{ sourceId: "settings.lisp", source }]);
      const result = generateFormBuilders({
        descriptors: prelude.descriptions.list(),
        forms: ["setting"],
        imports: [],
        mode: "ir",
      });

      expect(result.diagnostics).toEqual([]);
      expect(
        typecheckTypeScript(
          `${result.code}\nSetting.make("s1");\nSetting.make("s2", { enabled: false });\nSetting.make("s3", { enabled: true, note: "hi" });`,
        ),
      ).toEqual([]);

      const mod = executeGeneratedModule<{
        Setting: { make: (key: string, opts?: { enabled?: boolean; note?: string }) => Record<string, unknown> };
      }>(result.code, ["Setting"]);

      const omitted = mod.Setting.make("s1");
      expect(omitted).toEqual({ kind: "Setting", key: "s1" });
      expect("enabled" in omitted).toBe(false);
      expect("note" in omitted).toBe(false);

      const explicitFalse = mod.Setting.make("s2", { enabled: false });
      expect(explicitFalse).toEqual({ kind: "Setting", key: "s2", enabled: false });
      expect("enabled" in explicitFalse).toBe(true);
      expect(explicitFalse["enabled"]).toBe(false);

      const withBoth = mod.Setting.make("s3", { enabled: true, note: "" });
      expect(withBoth).toEqual({ kind: "Setting", key: "s3", enabled: true, note: "" });
    });

    test("supports explicit lowering adapters for domain helpers such as expr->rule", () => {
      const source = `(type Rule {:op String :expr String})
(type AccessIR {:kind "Access" :key Symbol :rule Rule})
(form (access key {:keys [when]})
  :types {:key (Declares AccessDecl) :when String}
  :ir AccessIR
  {:kind "Access" :key key :rule (expr->rule when)})`;
      const prelude = bootstrapFromSources([{ sourceId: "access.lisp", source }]);
      const result = generateFormBuilders({
        descriptors: prelude.descriptions.list(),
        forms: ["access"],
        imports: [
          'export interface Rule { readonly op: "expr"; readonly expr: string }',
          'function compileRule(expr: string): Rule { return { op: "expr", expr }; }',
        ],
        mode: "ir",
        adapters: {
          "expr->rule": {
            value: ([expr], ctx) => `compileRule(${ctx.lower(expr!)})`,
            type: () => "Rule",
          },
        },
      });

      expect(result.diagnostics).toEqual([]);
      expect(
        typecheckTypeScript(
          `${result.code}\nconst a = Access.make("demo.team", { when: "region == west" });\nconst op: "expr" = a.rule.op;`,
        ),
      ).toEqual([]);

      const mod = executeGeneratedModule<{
        Access: { make: (key: string, opts: { when: string }) => unknown };
      }>(result.code, ["Access"]);
      expect(mod.Access.make("demo.team", { when: "region == west" })).toEqual({
        kind: "Access",
        key: "demo.team",
        rule: { op: "expr", expr: "region == west" },
      });
    });
  });

  describe("named types and refinements retention", () => {
    const settingsPrelude = `
      (type DestinationAuth (Union "oauth-client-credentials" "api-key" "none"))
      (type EventName (Union "placement.created" "placement.updated" "employee.created"))
      (type DestinationIR {:kind "destination" :key Symbol :auth DestinationAuth})
      (type WebhookIR {:kind "webhook" :key Symbol :destination Symbol :events (List EventName :min-length 1)})

      (form (destination key {:keys [auth]})
        "Declares an outbound webhook destination."
        :types {:key (Declares DestinationDecl)
                :auth DestinationAuth}
        :ir DestinationIR
        {:kind "destination" :key key :auth auth})

      (form (webhook key {:keys [destination events]})
        "Subscribes a destination to one or more lifecycle events."
        :types {:key (Declares WebhookDecl)
                :destination (Refers DestinationDecl)
                :events (List EventName :min-length 1)}
        :ir WebhookIR
        {:kind "webhook" :key key :destination destination :events events})
    `;

    test("retains named types and non-empty list cardinality when namedTypes is supplied", () => {
      const prelude = bootstrapFromSources([{ sourceId: "settings.lisp", source: settingsPrelude }]);
      const schemas = generateTypeSchemas({
        sources: [{ id: "settings.lisp", source: settingsPrelude }],
      });
      const result = generateFormBuilders({
        descriptors: prelude.descriptions.list(),
        forms: ["destination", "webhook"],
        imports: [
          'export type DestinationAuth = "oauth-client-credentials" | "api-key" | "none";',
          'export type EventName = "placement.created" | "placement.updated" | "employee.created";',
        ],
        mode: "ir",
        namedTypes: schemas.typeNames,
        typeSources: prelude.sourceInputs,
      });

      expect(result.diagnostics).toEqual([]);
      expect(result.code).toContain("extends DestinationAuth");
      expect(result.code).toContain("readonly [EventName, ...(EventName)[]]");
      expect(result.code).not.toContain("extends unknown");

      // Valid inputs pass strict typechecking
      const validUsage = `
        const d = Destination.make("demo.payroll", { auth: "oauth-client-credentials" });
        const w = Webhook.make("demo.feed", { destination: "demo.payroll", events: ["placement.created"] });
      `;
      expect(typecheckTypeScript(`${result.code}\n${validUsage}`)).toEqual([]);

      // Malformed auth literal fails typecheck
      expect(
        typecheckTypeScript(
          `${result.code}\nDestination.make("demo.payroll", { auth: "basic-auth" });`,
        ).length,
      ).toBeGreaterThan(0);

      // Empty events list violates :min-length 1 and fails typecheck
      expect(
        typecheckTypeScript(
          `${result.code}\nWebhook.make("demo.feed", { destination: "demo.payroll", events: [] });`,
        ).length,
      ).toBeGreaterThan(0);

      // Invalid event name fails typecheck
      expect(
        typecheckTypeScript(
          `${result.code}\nWebhook.make("demo.feed", { destination: "demo.payroll", events: ["invalid.event"] });`,
        ).length,
      ).toBeGreaterThan(0);

      // Runtime output digest matches canonical JSON payload
      const mod = executeGeneratedModule<{
        Destination: { make: (key: string, opts: { auth: string }) => unknown };
        Webhook: { make: (key: string, opts: { destination: string; events: readonly string[] }) => unknown };
      }>(result.code, ["Destination", "Webhook"]);

      const destIr = mod.Destination.make("demo.payroll", { auth: "oauth-client-credentials" });
      const hookIr = mod.Webhook.make("demo.feed", {
        destination: "demo.payroll",
        events: ["placement.created"],
      });
      expect(hashSourceText(JSON.stringify(destIr))).toBe(
        hashSourceText(
          JSON.stringify({ kind: "destination", key: "demo.payroll", auth: "oauth-client-credentials" }),
        ),
      );
      expect(hashSourceText(JSON.stringify(hookIr))).toBe(
        hashSourceText(
          JSON.stringify({
            kind: "webhook",
            key: "demo.feed",
            destination: "demo.payroll",
            events: ["placement.created"],
          }),
        ),
      );
    });

    test("expands named types from typeSources even without namedTypes", () => {
      const prelude = bootstrapFromSources([{ sourceId: "settings.lisp", source: settingsPrelude }]);
      const result = generateFormBuilders({
        descriptors: prelude.descriptions.list(),
        forms: ["destination"],
        imports: [],
        mode: "ir",
        typeSources: prelude.sourceInputs,
      });

      expect(result.diagnostics).toEqual([]);
      expect(result.code).toContain('"oauth-client-credentials" | "api-key" | "none"');
      expect(result.code).not.toContain("extends unknown");
      expect(
        typecheckTypeScript(
          `${result.code}\nDestination.make("demo.payroll", { auth: "api-key" });`,
        ),
      ).toEqual([]);
      expect(
        typecheckTypeScript(
          `${result.code}\nDestination.make("demo.payroll", { auth: "bogus" });`,
        ).length,
      ).toBeGreaterThan(0);
    });
  });

  describe("truthiness narrowing (TS2367) and automatic pure helper lowering", () => {
    test("optional list defaults like (or yes []) pass strict TypeScript without TS2367", () => {
      const source = `(type BranchIR {:kind "Branch" :key Symbol :yes (List String) :hasYes Bool})
(form (branch key {:keys [yes]})
  :types {:key (Declares BranchDecl) :yes (Option (List String))}
  :ir BranchIR
  {:kind "Branch"
   :key key
   :yes (or yes [])
   :hasYes (not (not yes))})`;
      const prelude = bootstrapFromSources([{ sourceId: "branch.lisp", source }]);
      const result = generateFormBuilders({
        descriptors: prelude.descriptions.list(),
        forms: ["branch"],
        imports: [],
        mode: "ir",
      });

      expect(result.diagnostics).toEqual([]);
      expect(
        typecheckTypeScript(
          `${result.code}\nconst b1 = Branch.make("q1");\nconst b2 = Branch.make("q2", { yes: ["step-a", "step-b"] });`,
        ),
      ).toEqual([]);

      const mod = executeGeneratedModule<{
        Branch: { make: (key: string, opts?: { yes?: readonly string[] }) => unknown };
      }>(result.code, ["Branch"]);

      expect(mod.Branch.make("q1")).toEqual({
        kind: "Branch",
        key: "q1",
        yes: [],
        hasYes: false,
      });
      expect(mod.Branch.make("q2", { yes: ["step-a", "step-b"] })).toEqual({
        kind: "Branch",
        key: "q2",
        yes: ["step-a", "step-b"],
        hasYes: true,
      });
    });

    test("automatically lowers reusable pure prelude helpers without handwritten adapters", () => {
      const source = `(define default-version 1)
(define field [kind key label opts]
  (let [base {:kind kind :key (str key) :label label :version default-version}]
    (if (some? opts) (merge base opts) base)))
(define (field/translated kind key label)
  "Translated field helper delegating to field."
  (field kind key label {:translated true}))
(define step (fn [id {:keys [title next]}]
  (let [base {:id (str id) :title title}]
    (if (some? next) (assoc base :next (str next)) base))))
(define (flow->graph steps)
  {:nodes (map (fn [s] (get s :id)) steps)
   :count (count steps)})

(type FieldIR {:kind String :key String :label String :version Int :translated Bool})
(type StepIR {:id String :title String :next (Option String)})
(type FlowIR {:kind "Flow" :key Symbol :graph {:nodes (List String) :count Int}})

(form (text-field key {:keys [label]})
  :types {:key (Declares FieldDecl) :label String}
  :ir FieldIR
  (field/translated "text" key label))

(form (workflow-step id {:keys [title next]})
  :types {:id (Declares StepDecl) :title String :next (Option String)}
  :ir StepIR
  (step id {:title title :next next}))

(form (flow key {:keys [steps]})
  :types {:key (Declares FlowDecl) :steps (List workflow-step)}
  :ir FlowIR
  {:kind "Flow" :key key :graph (flow->graph steps)})`;

      const prelude = bootstrapFromSources([{ sourceId: "helpers.lisp", source }]);
      const result = generateFormBuilders({
        descriptors: prelude.descriptions.list(),
        forms: ["text-field", "workflow-step", "flow"],
        imports: [],
        mode: "ir",
        sources: prelude.sourceInputs,
      });

      expect(result.diagnostics).toEqual([]);
      expect(result.emittedForms).toEqual(["text-field", "workflow-step", "flow"]);
      expect(result.skippedForms).toEqual([]);

      const consumer = `
        const tf = TextField.make("first_name", { label: "First name" });
        const s1 = WorkflowStep.make("intro", { title: "Welcome", next: "sign" });
        const s2 = WorkflowStep.make("sign", { title: "Sign" });
        const fl = Flow.make("onboarding", { steps: [s1, s2] });
      `;
      expect(typecheckTypeScript(`${result.code}\n${consumer}`)).toEqual([]);

      const mod = executeGeneratedModule<{
        TextField: { make: (key: string, opts: { label: string }) => unknown };
        WorkflowStep: { make: (id: string, opts: { title: string; next?: string }) => unknown };
        Flow: { make: (key: string, opts: { steps: readonly unknown[] }) => unknown };
      }>(result.code, ["TextField", "WorkflowStep", "Flow"]);

      expect(mod.TextField.make("first_name", { label: "First name" })).toEqual({
        kind: "text",
        key: "first_name",
        label: "First name",
        version: 1,
        translated: true,
      });

      const step1 = mod.WorkflowStep.make("intro", { title: "Welcome", next: "sign" });
      const step2 = mod.WorkflowStep.make("sign", { title: "Sign" });
      expect(step1).toEqual({ id: "intro", title: "Welcome", next: "sign" });
      expect(step2).toEqual({ id: "sign", title: "Sign" });
      expect("next" in (step2 as Record<string, unknown>)).toBe(false);

      expect(mod.Flow.make("onboarding", { steps: [step1, step2] })).toEqual({
        kind: "Flow",
        key: "onboarding",
        graph: { nodes: ["intro", "sign"], count: 2 },
      });
    });

    test("reports recursive helpers cleanly instead of overflowing the stack", () => {
      const source = `(define (spin x) (spin x))
(type SpinIR {:value String})
(form (spinner x)
  :types {:x String}
  :ir SpinIR
  {:value (spin x)})`;
      const prelude = bootstrapFromSources([{ sourceId: "rec.lisp", source }]);
      const result = generateFormBuilders({
        descriptors: prelude.descriptions.list(),
        forms: ["spinner"],
        imports: [],
        mode: "ir",
        sources: prelude.sourceInputs,
      });

      expect(result.emittedForms).toEqual([]);
      expect(result.skippedForms).toEqual(["spinner"]);
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.code).toBe("codegen/unsupported-lowering");
      expect(result.diagnostics[0]?.message).toContain("recursive helper");
    });
  });
});
