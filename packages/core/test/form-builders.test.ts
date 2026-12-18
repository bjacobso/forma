import { generateBuilderParityCases } from "../src/node/builder-examples.js";
import { assertBuilderParity } from "../src/node/builder-parity.js";
import { describe, expect, test } from "vitest";
import ts from "typescript";
import { resolve } from "node:path";
import { bootstrapFromSources } from "../src/descriptor/bootstrap.js";
import {
  analyzeFormBuilders,
  FormBuilderCodegenError,
  generateFormBuilders,
  type FormBuilderLoweringAdapter,
} from "../src/descriptor/form-builders.js";
import { generateTypeSchemas } from "../src/descriptor/type-to-schema.js";
import { hashSourceText } from "../src/Source.js";

function typecheckTypeScript(source: string, exactOptionalPropertyTypes = false): readonly string[] {
  const file = resolve("test/__form_builders_check__.ts");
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
      exactOptionalPropertyTypes,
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
        {:kind "Account" :name Symbol :tier String :region (Optional String)})
      (type PolicyIR
        {:kind "Policy" :name Symbol :account Symbol :description (Optional String)})
      (type FieldIR
        {:kind "Field" :name Symbol :fieldType String :label (Optional String) :required Bool})
      (type SectionIR
        {:kind "Section" :name Symbol :fields (List FieldIR)})
      (type OnboardingFormIR
        {:kind "OnboardingForm" :name Symbol :sections (List SectionIR)})
      (type ChecklistIR
        {:kind "Checklist" :name Symbol :title (Optional String) :items (List FieldIR)})

      (define make-policy-ir [name account description]
        {:kind "Policy" :name name :account account :description description})

      (form (account name {:keys [tier region]})
        "Declares an onboarded tenant account."
        :types {:name (Declares AccountDecl)
                :tier (Union :free :pro :enterprise)
                :region (Optional String)}
        :ir AccountIR
        :check (fn [{:keys [name]}] [])
        {:kind "Account" :name name :tier tier :region region})

      (form (policy name account {:keys [description]})
        "Defines an access policy scoped to a declared account."
        :types {:name (Declares PolicyDecl)
                :account (Refers AccountDecl)
                :description (Optional String)}
        :ir PolicyIR
        :scope {:account (fn [{:keys [name]}] {})}
        :type (fn [{:keys [name]}] String)
        (make-policy-ir name account description))

      (form (field name field-type {:keys [label required]})
        "Declares a typed form field with an optional label and required flag."
        :types {:name (Declares FieldDecl)
                :field-type (Union :text :email :number :date)
                :label (Optional String)
                :required (Optional Bool)}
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
                :title (Optional String)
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
      const source = `(define some? [x] (not (nil? x)))
(type SettingIR {:kind "Setting" :key Symbol :enabled (Optional Bool) :note (Optional String)})
(form (setting key {:keys [enabled note]})
  :types {:key (Declares SettingDecl) :enabled (Optional Bool) :note (Optional String)}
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
      assertBuilderParity(prelude, { formName: "setting", source: "(setting s1)", build: () => omitted });
      assertBuilderParity(prelude, { formName: "setting", source: "(setting s2 :enabled false)", build: () => explicitFalse });
      assertBuilderParity(prelude, { formName: "setting", source: '(setting s3 :enabled true :note "")', build: () => withBoth });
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
    test("negates Boolean tests directly and preserves Forma truthiness for values", () => {
      const prelude = bootstrapFromSources("", `
        (type Result {:missing Bool :different Bool :negative Bool})
        (form (probe x) :types {:x Json} :ir Result
          {:missing (not (some? x)) :different (not (= x false)) :negative (not x)})`);
      const {code} = generateFormBuilders({
        descriptors:prelude.descriptions.list(), forms:["probe"], imports:[], mode:"ir", throwOnUnsupported:true,
      });
      expect(typecheckTypeScript(code)).toEqual([]);
      expect(code).not.toMatch(/\)\)\) === (undefined|null)/);
      const {Probe} = executeGeneratedModule<{Probe:{make(x:unknown):unknown}}>(code, ["Probe"]);
      for (const x of [null, undefined, false, true, 0, "", [], {}]) {
        expect(Probe.make(x)).toStrictEqual({
          missing:x == null, different:x !== false, negative:x == null || x === false,
        });
      }
    });

    test("optional list defaults like (or yes []) pass strict TypeScript without TS2367", () => {
      const source = `(type BranchIR {:kind "Branch" :key Symbol :yes (List String) :hasYes Bool})
(form (branch key {:keys [yes]})
  :types {:key (Declares BranchDecl) :yes (Optional (List String))}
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
(type StepIR {:id String :title String :next (Optional String)})
(type FlowIR {:kind "Flow" :key Symbol :graph {:nodes (List String) :count Int}})

(form (text-field key {:keys [label]})
  :types {:key (Declares FieldDecl) :label String}
  :ir FieldIR
  (field/translated "text" key label))

(form (workflow-step id {:keys [title next]})
  :types {:id (Declares StepDecl) :title String :next (Optional String)}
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

    test("emits module-level TypeScript functions for recursive pure helpers without overflowing the stack", () => {
      const source = `(define (join-all sep items)
  (if (= (count items) 0) ""
    (reduce (fn [acc item] (str acc sep item)) (first items) (rest items))))
(define (formula/fn head)
  (cond (= head "if") "IF" (= head "and") "AND" (= head "or") "OR" :else ""))
(define (formula/cmp head)
  (cond (= head "=") "=" (= head "!=") "<>" :else nil))
(define (formula/lit v)
  (cond
    (nil? v) "null"
    (boolean? v) (if v "true" "false")
    (string? v) (str "\\"" (join-all "\\\\\\"" (split v "\\"")) "\\"")
    :else (str v)))
(define (formula/print e)
  (if (list? e)
    (let [head (str (first e)) args (rest e)]
      (if (nil? (formula/cmp head))
        (str (formula/fn head) "(" (join-all ", " (map formula/print args)) ")")
        (str (formula/print (first args)) (formula/cmp head) (formula/print (nth args 1)))))
    (if (symbol? e) (str e) (formula/lit e))))

(type FormulaIR {:kind "Formula" :formula String})
(form (computed-formula expr)
  :types {:expr Any}
  :ir FormulaIR
  {:kind "Formula" :formula (str "=" (formula/print expr))})`;
      const prelude = bootstrapFromSources([{ sourceId: "formula.lisp", source }]);
      const result = generateFormBuilders({
        descriptors: prelude.descriptions.list(),
        forms: ["computed-formula"],
        imports: [],
        mode: "ir",
        sources: prelude.sourceInputs,
      });

      expect(result.diagnostics).toEqual([]);
      expect(result.emittedForms).toEqual(["computed-formula"]);
      expect(result.code).toContain("function __formaHelper_formulaPrint(");
      expect(typecheckTypeScript(result.code)).toEqual([]);

      const mod = executeGeneratedModule<{
        ComputedFormula: { make: (expr: unknown) => { kind: string; formula: string } };
      }>(result.code, ["ComputedFormula"]);

      expect(
        mod.ComputedFormula.make([Symbol.for("if"), [Symbol.for("="), Symbol.for("site"), "warehouse"], true, false]),
      ).toEqual({
        kind: "Formula",
        formula: '=IF(site="warehouse", true, false)',
      });
    });

    test("emits recursive flow->graph helper with conj, concat, and branching yes/no traversal", () => {
      const source = `(define (flow->graph from outlet steps)
  (get
    (reduce
      (fn [acc s]
        (if (get acc :done)
          acc
          (let [edge (if (nil? (get acc :outlet))
                       {:from (get acc :from) :to (get s :name)}
                       {:from (get acc :from) :to (get s :name) :branch (get acc :outlet)})
                nodes (conj (get acc :nodes) (get s :node))
                edges (conj (get acc :edges) edge)]
            (if (= (get s :step) "branch")
              (let [yes (flow->graph (get s :name) "yes" (get s :yes))
                    no (flow->graph (get s :name) "no" (get s :no))]
                {:done true :from (get s :name) :outlet nil
                 :graph {:nodes (concat nodes (get yes :nodes) (get no :nodes))
                         :edges (concat edges (get yes :edges) (get no :edges))}
                 :nodes [] :edges []})
              {:done false :from (get s :name) :outlet nil :nodes nodes :edges edges
               :graph {:nodes nodes :edges edges}}))))
      {:done false :from from :outlet outlet :nodes [] :edges [] :graph {:nodes [] :edges []}}
      steps)
    :graph))

(type WorkflowIR {:kind "Workflow" :graph Any})
(form (workflow start steps)
  :types {:start String :steps (List Any)}
  :ir WorkflowIR
  {:kind "Workflow" :graph (flow->graph start nil steps)})`;
      const prelude = bootstrapFromSources([{ sourceId: "flow.lisp", source }]);
      const result = generateFormBuilders({
        descriptors: prelude.descriptions.list(),
        forms: ["workflow"],
        imports: [],
        mode: "ir",
        sources: prelude.sourceInputs,
      });

      expect(result.diagnostics).toEqual([]);
      expect(typecheckTypeScript(result.code)).toEqual([]);

      const mod = executeGeneratedModule<{
        Workflow: { make: (start: string, steps: readonly unknown[]) => { kind: string; graph: { nodes: unknown[]; edges: unknown[] } } };
      }>(result.code, ["Workflow"]);

      const wf = mod.Workflow.make("trigger", [
        {
          step: "branch",
          name: "check",
          node: { type: "branch", name: "check" },
          yes: [{ step: "node", name: "yes-task", node: { type: "action", name: "yes-task" }, yes: [], no: [] }],
          no: [{ step: "node", name: "no-task", node: { type: "action", name: "no-task" }, yes: [], no: [] }],
        },
      ]);
      expect(wf.graph.nodes).toEqual([
        { type: "branch", name: "check" },
        { type: "action", name: "yes-task" },
        { type: "action", name: "no-task" },
      ]);
      expect(wf.graph.edges).toEqual([
        { from: "trigger", to: "check" },
        { from: "check", to: "yes-task", branch: "yes" },
        { from: "check", to: "no-task", branch: "no" },
      ]);
    });
  });

  test("child builders compose through record aliases with optional fields", () => {
    const source = `
(type Label String)
(type ItemIR {:kind "item" :id String :enabled (Optional Bool) :label (Optional Label)})
(type Child ItemIR)
(type CollectionIR {:items (List Child)})
(form (item id {:keys [enabled label]})
  :types {:id String :enabled (Optional Bool) :label (Optional String)}
  :ir ItemIR
  {:kind "item" :id id :enabled enabled :label label})
(form (collection name {:keys [title]} child ...)
  :types {:name String :title String :child (List Child)}
  :ir CollectionIR
  {:items child})`;
    const prelude = bootstrapFromSources([{ sourceId: "composition.lisp", source }]);
    const { code } = generateFormBuilders({
      descriptors: prelude.descriptions.list(), forms: ["item", "collection"], mode: "ir",
      imports: [], sources: prelude.sourceInputs, throwOnUnsupported: true,
    });
    const usage = `${code}
      const a = Item.make("a");
      const b = Item.make("b", { enabled: false, label: "" });
      const result: CollectionIR = Collection.make("x", { title: "X" }, [a, b]);
      const id: "a" = Collection.make("x", { title: "X" }, [a]).items[0].id;
      // @ts-expect-error the child identifier is still required
      Collection.make("x", { title: "X" }, [{ kind: "item" }]);
      // @ts-expect-error a present field must have the declared type
      Collection.make("x", { title: "X" }, [{ kind: "item", id: "a", enabled: "false" }]);
      // @ts-expect-error the record discriminator must match
      Collection.make("x", { title: "X" }, [{ kind: "other", id: "a" }]);
    `;
    expect(typecheckTypeScript(usage)).toEqual([]);
    expect(typecheckTypeScript(usage, true)).toEqual([]);
    const { Item, Collection } = executeGeneratedModule<{
      Item: { make(id: string, options?: { enabled: boolean; label: string }): unknown };
      Collection: { make(name: string, options: { title: string }, children: unknown[]): unknown };
    }>(code, ["Item", "Collection"]);
    assertBuilderParity(prelude, {
      formName: "collection",
      source: '(collection "x" :title "X" (item "a") (item "b" :enabled false :label ""))',
      build: () => Collection.make("x", { title: "X" }, [Item.make("a"), Item.make("b", { enabled: false, label: "" })]),
    });
  });

  test("variant builders compose with fluent parents across optional input combinations", () => {
    const source = `
(type (Identity T) T)
(type PartIR {:style (Union "short" "long") :active (Optional (Identity Bool)) :note (Optional String)})
(type SetIR {:parts (List PartIR)})
(form (part style {:keys [active note]})
  :types {:style (Union "short" "long") :active (Optional Bool) :note (Optional String)}
  :ir PartIR
  {:style style :active active :note note})
(type bundle-child PartIR)
(form (bundle id child ...)
  :examples [[(bundle first (part "short"))]]
  :types {:id (Declares Bundle) :child (List bundle-child)}
  :ir SetIR
  {:parts child})`;
    const prelude = bootstrapFromSources([{ sourceId: "variants.lisp", source }]);
    const { code } = generateFormBuilders({
      descriptors: prelude.descriptions.list(), forms: ["part", "bundle"], mode: "ir",
      imports: [], typeSources: prelude.sourceInputs, throwOnUnsupported: true,
      emitUnifiedConstructors: true,
    });
    type Options = { active?: boolean; note?: string };
    const { Bundle, Part } = executeGeneratedModule<{
      Bundle: { make(id: string): { add(part: unknown): { ir: unknown } } };
      Part: Record<"short" | "long", (options: Options) => unknown>;
    }>(code, ["Bundle", "Part"]);
    const [example] = prelude.descriptions.getExamples("bundle");
    assertBuilderParity(prelude, {
      formName: "bundle", source: example!,
      build: () => Bundle.make("first").add(Part.short({})).ir,
    });
    const checks: string[] = [];
    for (const style of ["short", "long"] as const) {
      for (const options of [{}, { active: false }, { note: "" }, { active: false, note: "" }]) {
        const fields = Object.entries(options).map(([k, v]) => ` :${k} ${JSON.stringify(v)}`).join("");
        const args = JSON.stringify(options);
        checks.push(`Bundle.make("first").add(Part.${style}(${args}));`);
        checks.push(`Bundle.make("first", [Part.make("${style}", ${args})]);`);
        assertBuilderParity(prelude, {
          formName: "bundle",
          source: `(bundle first (part "${style}"${fields}))`,
          build: () => Bundle.make("first").add(Part[style](options)).ir,
        });
      }
    }
    expect(typecheckTypeScript([code, ...checks].join("\n"))).toEqual([]);
  });

  test("runs declared examples and single-slot variants against a compiled SDK", () => {
    const source = `
(type DeviceIR {:mode String :enabled (Optional Bool) :name String})
(form (device name {:keys [mode is-enabled]})
  :examples [[(device "demo" :mode "auto")]]
  :types {:name String :mode (Union "auto" "manual") :is-enabled (Optional Bool)}
  :ir DeviceIR
  {:mode mode :enabled is-enabled :name name})`;
    const prelude = bootstrapFromSources([{ sourceId: "device.lisp", source }]);
    const { code } = generateFormBuilders({
      descriptors: prelude.descriptions.list(), forms: ["device"], mode: "ir",
      imports: [], optionKeyStyle: "camelCase", throwOnUnsupported: true,
    });
    const { Device } = executeGeneratedModule<{ Device: object }>(code, ["Device"]);
    const cases = generateBuilderParityCases(prelude, {
      formName: "device", builder: Device, optionKeyStyle: "camelCase",
    });
    expect(cases.map(c => c.variation)).toEqual([
      "original", 'mode: "manual"', "is-enabled: false", "is-enabled: true",
    ]);
    for (const c of cases) assertBuilderParity(prelude, c);
  });

  describe("whole payload parity", () => {
    const source = `
(type EventIR {:key String :note (Optional String) :extra Json :matched Bool})
(form (event key {:keys [tags note]})
  :types {:key String :tags (List String) :note (Optional String)}
  :ir EventIR
  {:key key :note note :extra {:present false :raw note}
   :matched (contains? tags "created")})`;
    const prelude = bootstrapFromSources([{ sourceId: "event.lisp", source }]);

    test("checks the selected declaration before serialization", () => {
      const code = generateFormBuilders({
        descriptors: prelude.descriptions.list(), forms: ["event"], mode: "ir", imports: [],
      }).code;
      const { Event } = executeGeneratedModule<{
        Event: { make(key: string, options: { tags: string[]; note?: string }): unknown };
      }>(code, ["Event"]);
      const omitted = '(event "x" :tags ["created"])';
      assertBuilderParity(prelude, { formName: "event", source: omitted,
        build: () => Event.make("x", { tags: ["created"] }) });
      assertBuilderParity(prelude, { formName: "event", source: omitted + ' (event "y" :tags [] :note "")',
        declarationIndex: 1, build: () => Event.make("y", { tags: [], note: "" }) });
      expect(typecheckTypeScript(`${code}
        const result: EventIR = Event.make("x", { tags: ["created"] });
        const absent: null = Event.make("x", { tags: [] }).extra.raw;
        const present: "hi" | null = Event.make("x", { tags: [], note: "hi" }).extra.raw;
      `)).toEqual([]);
    });

    test("projects nested optionals through a tagged union and recursive lists", () => {
      const source = `
(type Tree {:items (List (Union {:kind "raw" :note Json} {:kind "typed" :note (Optional String)}))
            :children (List Tree)})
(form (tree label) :types {:label String} :ir Tree
  {:items [{:kind "raw" :note nil} {:kind "typed" :note nil}]
   :children [{:items [{:kind "typed" :note label}] :children []}]})`;
      const prelude = bootstrapFromSources([{ sourceId: "tree.lisp", source }]);
      const { code } = generateFormBuilders({
        descriptors: prelude.descriptions.list(), forms: ["tree"], mode: "ir", imports: [],
      });
      const { Tree } = executeGeneratedModule<{ Tree: { make(label: string): unknown } }>(code, ["Tree"]);
      assertBuilderParity(prelude, {
        formName: "tree", source: '(tree "")', build: () => Tree.make(""),
      });
      expect(typecheckTypeScript(`${code}
        const raw: null = Tree.make("").items[0].note;
        const typed: undefined = Tree.make("").items[1].note;
      `)).toEqual([]);
    });

    test("contains? uses structural list membership, substrings and own record keys", () => {
      const source = `
(type MatchesIR {:item Bool :index Bool :substring Bool :own Bool :inherited Bool})
(form (matches label) :types {:label String} :ir MatchesIR
  {:item (contains? [{:a 1 :b label}] {:b label :a 1})
   :index (contains? ["a"] 0)
   :substring (contains? label "bc")
   :own (contains? {:ok false} :ok)
   :inherited (contains? {} "constructor")})`;
      const prelude = bootstrapFromSources([{ sourceId: "matches.lisp", source }]);
      const { code } = generateFormBuilders({
        descriptors: prelude.descriptions.list(), forms: ["matches"], mode: "ir", imports: [],
      });
      const { Matches } = executeGeneratedModule<{ Matches: { make(label: string): unknown } }>(code, ["Matches"]);
      assertBuilderParity(prelude, {
        formName: "matches", source: '(matches "abc")', build: () => Matches.make("abc"),
      });
      expect(typecheckTypeScript(code)).toEqual([]);
    });

    test("rejects missing and undefined mismatches even if JSON serialization hides them", () => {
      const example = {
        formName: "event", source: '(event "x" :tags [])',
        build: () => ({ key: "x", note: undefined, extra: { present: false, raw: null }, matched: false }),
      };
      expect(() => assertBuilderParity(prelude, example)).toThrow(/undefined/);
      expect(() => assertBuilderParity(prelude, { ...example, formName: "other" })).toThrow(/other/);
      expect(() => assertBuilderParity(prelude, { ...example, source: example.source.repeat(2) })).toThrow(/declarationIndex/);
    });
  });

  describe("IR fidelity", () => {
    function generate(source: string, forms: string[]) {
      const sources = [{ sourceId: "fidelity.lisp", source }];
      const prelude = bootstrapFromSources(sources);
      const result = generateFormBuilders({
        descriptors: prelude.descriptions.list(), forms, mode: "ir", imports: [],
        typeSources: sources, throwOnUnsupported: true,
      });
      expect(result.diagnostics).toEqual([]);
      return { code: result.code, prelude };
    }

    test("a copied helper result and callback records satisfy the public contract", () => {
      const { code, prelude } = generate(`(define item [v] {:kind "item" :value v})
(define base [visible] {:enabled (or false false)
                         :rule (if visible {:effect "SHOW"} nil)})
(type ViewIR {:rule Any :enabled Bool :items Any})
(form (view visible names) :types {:visible Bool :names (List String)} :ir ViewIR
  (assoc (base visible) :items (map item names)))`, ["view"]);
      expect(typecheckTypeScript(`${code}
        declare const args: Parameters<typeof View.make>;
        const view: ViewIR = View.make(...args);
        const check: {readonly enabled: false; readonly rule: {effect: "SHOW"} | null;
          readonly items: readonly {kind: "item"; value: string}[]} = View.make(true, ["a"]);
        // @ts-expect-error wrong discriminant
        const wrong: "HIDE" = View.make(true, []).rule!.effect;
      `)).toEqual([]);
      const { View } = executeGeneratedModule<{ View: { make(flag: boolean, names: string[]): unknown } }>(code, ["View"]);
      assertBuilderParity(prelude, { formName: "view", source: '(view true ["a" "b"])', build: () => View.make(true, ["a", "b"]) });
    });

    test("syntax symbols and literal strings agree with elaboration under recursion", () => {
      const {code, prelude} = generate(`(define print/value [x]
  (if (list? x) (str (first x) "(" (print/value (nth x 1)) ")")
    (if (symbol? x) (str x) (str "'" x "'"))))
(define deps [x]
  (if (list? x) (deps (nth x 1)) (if (symbol? x) [(str x)] [])))
(type RenderIR {:text String :deps (List String)})
(form (render expr) :types {:expr Syntax} :ir RenderIR
  {:text (print/value expr) :deps (deps expr)})`, ["render"]);
      expect(typecheckTypeScript(code)).toEqual([]);
      const { Render } = executeGeneratedModule<{ Render: { make(x: unknown): unknown } }>(code, ["Render"]);
      for (const [source, input] of [
        ['(render (format "name"))', [Symbol.for("format"), "name"]],
        ['(render (format name))', [Symbol.for("format"), Symbol.for("name")]],
      ] as const) {
        assertBuilderParity(prelude, { formName: "render", source, build: () => Render.make(input) });
      }
    });

    test("a prelude SDK can require ordered records and symbol positions", () => {
      const source = `(type EntryIR {:keys (List String) :op String})
(form (entry fields expression) :types {:fields (Record String) :expression Syntax} :ir EntryIR
  {:keys (keys fields) :op (str (first expression))})`;
      const prelude = bootstrapFromSources([{ sourceId: "entry.lisp", source }]);
      const { code } = generateFormBuilders({
        descriptors: prelude.descriptions.list(), forms: ["entry"], mode: "ir", imports: [],
        typeOverrides: {
          "entry.expression": "readonly [symbol, symbol, string]",
          "entry.fields": "FormaOrderedRecord<string>",
        },
      });
      expect(typecheckTypeScript(`${code}
        const fields = formaOrderedRecord([["2", "two"], ["1", "one"]]);
        Entry.make(fields, [Symbol.for("="), Symbol.for("field"), "ready"]);
        // @ts-expect-error the reference must be a symbol
        Entry.make(fields, [Symbol.for("="), "field", "ready"]);
        // @ts-expect-error ordinary records have no source order evidence
        Entry.make({"2":"two"}, [Symbol.for("="), Symbol.for("field"), "ready"]);
      `)).toEqual([]);
    });

    test("orders numeric keys, keeps special own fields and refuses ambiguous inputs", () => {
      const { code } = generate(`(type KeysIR {:keys Any :values Any :entries Any :record Any :missing Any})
(form (inspect-keys fields) :types {:fields (Record String)} :ir KeysIR
  (let [updated (assoc fields "10" "changed" "1" "one")]
    {:keys (keys (dissoc updated "1")) :values (vals updated)
     :entries (meta/entries {"10" "ten" "2" "two"})
     :record (assoc {"__proto__" "first" "" "empty"} "__proto__" "second" ":x" "colon")
     :missing (get fields "constructor" "absent")}))`, ["inspect-keys"]);
      expect(typecheckTypeScript(`${code}
        const result: InspectKeysIR = InspectKeys.make(formaOrderedRecord([["10", "ten"], ["2", "two"]]));
        const updated = InspectKeys.make({}).record;
        const overwritten: "second" = updated["__proto__"];
        const usable: typeof updated["__proto__"] = "second";
      `)).toEqual([]);
      const { InspectKeys, formaOrderedRecord } = executeGeneratedModule<{
        InspectKeys: { make(fields: Record<string, string>): Record<string, unknown> };
        formaOrderedRecord(entries: string[][]): Record<string, string>;
      }>(code, ["InspectKeys", "formaOrderedRecord"]);
      const input = formaOrderedRecord([["10", "ten"], ["2", "two"]]);
      expect(InspectKeys.make(input)).toStrictEqual({
        keys: ["10", "2"], values: ["changed", "two", "one"],
        entries: [["10", "ten"], ["2", "two"]],
        record: { ["__proto__"]: "second", "": "empty", ":x": "colon" }, missing: "absent",
      });
      expect(input["10"]).toBe("ten");
      expect(() => InspectKeys.make({ "10": "ten", "2": "two" })).toThrow(/formaOrderedRecord/);
    });

    test("allocates distinct stable names for recursive helpers with identical camel case", () => {
      const source = `(define walk/a [x] (if (nil? x) "a" (walk/a nil)))
(define walk-a [x] (if (nil? x) "b" (walk-a nil)))
(type WalkIR {:out String})
(form (walk x) :types {:x String} :ir WalkIR {:out (str (walk/a x) (walk-a x))})`;
      const { code, prelude } = generate(source, ["walk"]);
      expect(generate(source, ["walk"]).code).toBe(code);
      expect(typecheckTypeScript(code)).toEqual([]);
      const { Walk } = executeGeneratedModule<{Walk: {make(x: string): unknown}}>(code, ["Walk"]);
      assertBuilderParity(prelude, { formName: "walk", source: '(walk "start")', build: () => Walk.make("start") });
    });
  });

  describe("meta/entries, record transformations, and literal preservation", () => {
    test("lowers compact, choice/values, choice/labels, and dynamic record transforms while preserving falsy non-nil values", () => {
      const source = `(define compact [record]
  (reduce (fn [result [key value]]
            (if (nil? value) result (assoc result key value)))
    {} (meta/entries record)))
(define choice/values [choices]
  (map (fn [[value _]] (keyword/name value)) (meta/entries choices)))
(define choice/labels [choices]
  (reduce (fn [labels [value label]]
            (assoc labels (keyword/name value) {:label label}))
    {} (meta/entries choices)))

(type FieldIR {:kind "Select" :options Any :values (List String) :labels Any})
(form (select-field {:keys [flag count text items nested omitted choices]})
  :types {:flag (Optional Bool)
          :count (Optional Int)
          :text (Optional String)
          :items (Optional (List String))
          :nested (Optional (Record String))
          :omitted (Optional String)
          :choices (Record String)}
  :ir FieldIR
  {:kind "Select"
   :options (compact {:flag flag :count count :text text :items items :nested nested :omitted omitted})
   :values (choice/values choices)
   :labels (choice/labels choices)})`;
      const prelude = bootstrapFromSources([{ sourceId: "records.lisp", source }]);
      const result = generateFormBuilders({
        descriptors: prelude.descriptions.list(),
        forms: ["select-field"],
        imports: [],
        mode: "ir",
        sources: prelude.sourceInputs,
      });

      expect(result.diagnostics).toEqual([]);
      expect(typecheckTypeScript(result.code)).toEqual([]);

      const mod = executeGeneratedModule<{
        SelectField: {
          make: (opts: {
            flag?: boolean;
            count?: number;
            text?: string;
            items?: readonly string[];
            nested?: Readonly<Record<string, string>>;
            omitted?: string;
            choices: Readonly<Record<string, string>>;
          }) => { kind: string; options: Record<string, unknown>; values: string[]; labels: Record<string, { label: string }> };
        };
      }>(result.code, ["SelectField"]);

      const out = mod.SelectField.make({
        flag: false,
        count: 0,
        text: "",
        items: [],
        nested: {},
        choices: { ca: "California", ny: "New York" },
      });

      // compact omits nil/undefined while preserving false, 0, "", [], {}
      expect(out.options).toEqual({ flag: false, count: 0, text: "", items: [], nested: {} });
      expect("omitted" in out.options).toBe(false);
      expect(out.values).toEqual(["ca", "ny"]);
      expect(out.labels).toEqual({
        ca: { label: "California" },
        ny: { label: "New York" },
      });
    });

    test("preserves nested literal discriminants through helper bindings for discriminated union assignment", () => {
      const source = `(define step [name node]
  {:step "node"
   :name (str name)
   :node node
   :yes []
   :no []})

(type StepIR {:step "node" :name String :node Any :yes (List Any) :no (List Any)})
(form (create-task name form)
  :types {:name Symbol :form (Refers FormDef)}
  :ir StepIR
  (step name
    {:type "action"
     :name (str name)
     :action_type "create_task"
     :action_params
       {:params_type "create_task"
        :form {:kind "form" :key (str form)}}}))`;
      const prelude = bootstrapFromSources([{ sourceId: "steps.lisp", source }]);
      const result = generateFormBuilders({
        descriptors: prelude.descriptions.list(),
        forms: ["create-task"],
        imports: [],
        mode: "ir",
        sources: prelude.sourceInputs,
      });

      expect(result.diagnostics).toEqual([]);

      const positiveCheck = `
        type ActionNode = {
          readonly type: "action";
          readonly action_type: "create_task";
          readonly action_params: {
            readonly params_type: "create_task";
            readonly form: {
              readonly kind: "form";
              readonly key: string;
            };
          };
        };
        const built = CreateTask.make("assign", "demo.handbook");
        const action: ActionNode = built.node;
        const stepKind: "node" = built.step;
      `;
      expect(typecheckTypeScript(`${result.code}\n${positiveCheck}`)).toEqual([]);

      // Negative test: wrong discriminant must fail strict TypeScript
      const negativeCheck = `
        type WrongNode = { readonly type: "branch" };
        const built = CreateTask.make("assign", "demo.handbook");
        const bad: WrongNode = built.node;
      `;
      expect(typecheckTypeScript(`${result.code}\n${negativeCheck}`).length).toBeGreaterThan(0);
    });

    test("supports unary builtins as first-class callbacks in map without leaking JS index args", () => {
      const source = `(type MappedIR {:strings (List String) :names (List String)})
(form (mapped {:keys [items keys]})
  :types {:items (List String) :keys (List Symbol)}
  :ir MappedIR
  {:strings (map str items)
   :names (map keyword/name keys)})`;
      const prelude = bootstrapFromSources([{ sourceId: "callbacks.lisp", source }]);
      const result = generateFormBuilders({
        descriptors: prelude.descriptions.list(),
        forms: ["mapped"],
        imports: [],
        mode: "ir",
        sources: prelude.sourceInputs,
      });

      expect(result.diagnostics).toEqual([]);
      expect(typecheckTypeScript(result.code)).toEqual([]);

      const mod = executeGeneratedModule<{
        Mapped: { make: (opts: { items: readonly string[]; keys: readonly string[] }) => { strings: string[]; names: string[] } };
      }>(result.code, ["Mapped"]);

      expect(mod.Mapped.make({ items: ["a", "b"], keys: [":first", "second"] })).toEqual({
        strings: ["a", "b"],
        names: ["first", "second"],
      });
      expect(mod.Mapped.make({ items: [], keys: [] })).toEqual({
        strings: [],
        names: [],
      });
    });
  });

  describe("public contracts, camelCase options, unified constructors, and analyzeFormBuilders", () => {
    test("emits named Options interfaces, camelCase option keys, and unified make constructors", () => {
      const source = `(type GroupIR {:kind "Group" :key Symbol :tier String :accessWhen (Optional String)})
(form (group key tier {:keys [access-when share-with]})
  :types {:key (Declares GroupDecl)
          :tier (Union :free :pro)
          :access-when (Optional String)
          :share-with (Optional (List String))}
  :ir GroupIR
  {:kind "Group" :key key :tier tier :accessWhen access-when :shareWith (or share-with [])})`;
      const prelude = bootstrapFromSources([{ sourceId: "contracts.lisp", source }]);
      const result = generateFormBuilders({
        descriptors: prelude.descriptions.list(),
        forms: ["group"],
        imports: [],
        mode: "ir",
        emitOptionTypes: true,
        optionKeyStyle: "camelCase",
        emitUnifiedConstructors: true,
      });

      expect(result.diagnostics).toEqual([]);
      expect(result.code).toContain("export interface GroupOptions");
      expect(result.code).toContain('"accessWhen"');
      expect(result.code).toContain('"shareWith"');
      expect(result.code).toContain("  make: ");

      const consumer = `
        const opts: GroupOptions = { accessWhen: "ca", shareWith: ["ops"] };
        const g1 = Group.pro("west", opts);
        const g2 = Group.make("free", "east", { accessWhen: "ny" });
      `;
      expect(typecheckTypeScript(`${result.code}\n${consumer}`)).toEqual([]);

      const mod = executeGeneratedModule<{
        Group: {
          pro: (key: string, opts?: { accessWhen?: string; shareWith?: readonly string[] }) => unknown;
          make: (tier: "free" | "pro", key: string, opts?: { accessWhen?: string }) => unknown;
        };
      }>(result.code, ["Group"]);

      expect(mod.Group.pro("west", { accessWhen: "ca", shareWith: ["ops"] })).toEqual({
        kind: "Group",
        key: "west",
        tier: "pro",
        accessWhen: "ca",
        shareWith: ["ops"],
      });
      expect(mod.Group.make("free", "east", { accessWhen: "ny" })).toEqual({
        kind: "Group",
        key: "east",
        tier: "free",
        accessWhen: "ny",
        shareWith: [],
      });
    });

    test("analyzeFormBuilders reports supported forms, multiple unsupported ops, helper paths, and required adapters", () => {
      const source = `(define (wrap-rule r) (expr->rule r))
(type GoodIR {:kind "Good" :key Symbol})
(type BadIR {:kind "Bad" :a Any :b Any})
(form (good key)
  :types {:key (Declares GoodDecl)}
  :ir GoodIR
  :check (fn [_] [])
  {:kind "Good" :key key})
(form (bad a b)
  :types {:a Any :b Any}
  :ir BadIR
  {:kind "Bad" :a (wrap-rule a) :b (custom/op b)})`;
      const prelude = bootstrapFromSources([{ sourceId: "analyze.lisp", source }]);
      const report = analyzeFormBuilders({
        descriptors: prelude.descriptions.list(),
        forms: ["good", "bad"],
        mode: "ir",
        sources: prelude.sourceInputs,
      });

      expect(report.supported).toEqual(["good"]);
      expect(report.unsupported).toEqual(["bad"]);
      expect(report.requiredAdapters).toEqual(["custom/op", "expr->rule"]);

      const goodEntry = report.forms.find((f) => f.form === "good")!;
      expect(goodEntry.supported).toBe(true);
      expect(goodEntry.hasValidationHooks).toBe(true);
      expect(goodEntry.validationHooks).toEqual([":check"]);

      const badEntry = report.forms.find((f) => f.form === "bad")!;
      expect(badEntry.supported).toBe(false);
      expect(badEntry.requiredAdapters).toEqual(["custom/op", "expr->rule"]);
      expect(badEntry.usedHelpers).toEqual(["wrap-rule"]);
      expect(badEntry.diagnostics.some((d) => d.message.includes("bad -> wrap-rule"))).toBe(true);
      expect(badEntry.diagnostics.some((d) => d.message.includes("custom/op"))).toBe(true);
    });
  });
});
