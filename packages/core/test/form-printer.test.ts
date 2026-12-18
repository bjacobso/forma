import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { bootstrapFromSources } from "../src/descriptor/bootstrap.js";
import { elaborateProgram } from "../src/descriptor/elaborate.js";
import {
  emitCheckedFormLisp,
  emitFormLisp,
  printFormSExpr,
  type EmitFormLispOptions,
} from "../src/descriptor/form-printer.js";
import { preludeSource } from "../src/Preludes.js";
import * as T from "../src/reader/types.js";

const testDir = dirname(fileURLToPath(import.meta.url));
const compiler = preludeSource("compiler.lisp");
const httpApi = preludeSource("http-api.lisp");

describe("form-printer", () => {
  test("checked printing restores declared references, optional keys and mapped identifiers", () => {
    const prelude = bootstrapFromSources("", `
      (type Mode (Union "auto" "manual"))
      (type TargetIR {:key String})
      (form (target key) :types {:key (Declares Target)}
        :ir TargetIR {:key (str key)})
      (type RouteIR {:target String :mode Mode :via (Optional String) :labels (List {:id String})})
      (form (route target {:keys [mode via labels]})
        :types {:target (Refers Target) :mode Mode :via (Optional Symbol) :labels (List Symbol)}
        :ir RouteIR
        {:target (str target) :mode mode :via (if (nil? via) nil (str via))
         :labels (map (fn [target] {:id (str target)}) labels)})`);
    const setup = [{sourceId:"defs.lisp",source:"(target app.main)"}];
    const payload = {target:"app.main", mode:"auto", labels:[{id:"blue"},{id:"red"}]};
    const printed = emitCheckedFormLisp(prelude,"route",payload,{setup});
    expect(printed).toBe('(route app.main :mode "auto" :labels [blue red])');
    expect(emitCheckedFormLisp(prelude,"route",{...payload,via:"node",labels:[]},{setup}))
      .toBe('(route app.main :mode "auto" :via node :labels [])');
    expect(() => emitCheckedFormLisp(prelude,"route",payload)).toThrow(/app.main/);
    expect(() => emitCheckedFormLisp(prelude,"route",{...payload,extra:false},{setup})).toThrow(/round-trip/);
    expect(() => emitCheckedFormLisp(prelude,"route",{...payload,via:"a b"},{setup})).toThrow(/identifier/);
    expect(() => emitCheckedFormLisp(prelude,"route",payload,{setup,printers:{
      route: () => '(route app.main :mode "manual" :labels [])',
    }})).toThrow(/round-trip/);
  });

  test("auto-inverts simple declarative forms and round-trips through elaboration", () => {
    const preludeSrc = `
(type JobIR {:kind "Job" :name Symbol :queue String :retries Int :urgent Bool :owner (Optional String) :tags (Optional (List String))})

(form (job name queue {:keys [retries urgent owner tags]})
  :types {:name (Declares JobDecl)
          :queue String
          :retries Int
          :urgent Bool
          :owner (Optional String)
          :tags (Optional (List String))}
  :ir JobIR
  {:kind "Job" :name name :queue queue :retries retries :urgent urgent :owner owner :tags tags})
`;
    const prelude = bootstrapFromSources(compiler, preludeSrc);
    const descriptors = prelude.descriptions.list();

    const source = `(job send-invoice "billing" :retries 3 :urgent true :tags ["email" "pdf"])`;
    const first = elaborateProgram(source, { prelude });
    expect(first.diagnostics).toEqual([]);
    const decl = first.declarations[0]!;
    const descriptor = prelude.descriptions.get(decl.formName)!;

    const printed = emitFormLisp(descriptor, decl.payload, descriptors);
    expect(printed).toBe(
      `(job send-invoice "billing" :retries 3 :urgent true :tags ["email" "pdf"])`,
    );

    const second = elaborateProgram(printed, { prelude });
    expect(second.diagnostics).toEqual([]);
    expect(second.declarations[0]!.payload).toEqual(decl.payload);
  });

  test("auto-inverts nested children with ... and dispatches recursively by :kind (http-api round-trip)", () => {
    const prelude = bootstrapFromSources(compiler, httpApi);
    const descriptors = prelude.descriptions.list();

    const source = `
(api Health
  (group system
    (endpoint health :get "/health" :success String)
    (endpoint status :post "/status" :payload {:ok Bool} :success Int)))
`;
    const first = elaborateProgram(source, { prelude });
    expect(first.diagnostics).toEqual([]);
    const decl = first.declarations[0]!;
    const descriptor = prelude.descriptions.get(decl.formName)!;

    const printed = emitFormLisp(descriptor, decl.payload, descriptors);
    expect(printed).toContain("(api Health");
    expect(printed).toContain("(group system");
    expect(printed).toContain('(endpoint health :get "/health" :success String)');
    expect(printed).toContain('(endpoint status :post "/status" :payload {:ok Bool} :success Int)');

    const second = elaborateProgram(printed, { prelude });
    expect(second.diagnostics).toEqual([]);
    expect(second.declarations[0]!.payload).toEqual(decl.payload);
  });

  test("evaluates custom :print hooks with lisp/children and lisp/print", () => {
    const preludeSrc = `
(type StepIR {:kind "Step" :id Symbol :action String})
(type FlowIR {:kind "Flow" :name Symbol :lead StepIR :rest (List StepIR)})

(form (step id action)
  :types {:id (Declares StepDecl) :action String}
  :ir StepIR
  {:kind "Step" :id id :action action})

(form (flow name lead rest ...)
  :types {:name (Declares FlowDecl) :lead step :rest (List step)}
  :ir FlowIR
  :print (fn [ir]
    \`(flow ~(lisp/sym (get ir :name))
       ~(lisp/print (get ir :lead))
       ~@(lisp/children (get ir :rest))))
  (let [normalized-name name]
    {:kind "Flow" :name normalized-name :lead lead :rest rest}))
`;
    const prelude = bootstrapFromSources(compiler, preludeSrc);
    const descriptors = prelude.descriptions.list();

    const source = `
(flow onboarding
  (step collect "collect-w4")
  (step verify "verify-id")
  (step activate "activate-badge"))
`;
    const first = elaborateProgram(source, { prelude });
    expect(first.diagnostics).toEqual([]);
    const decl = first.declarations[0]!;
    const descriptor = prelude.descriptions.get(decl.formName)!;

    const printed = emitFormLisp(descriptor, decl.payload, descriptors);
    expect(printed).toContain("(flow onboarding");
    expect(printed).toContain('(step collect "collect-w4")');
    expect(printed).toContain('(step verify "verify-id")');
    expect(printed).toContain('(step activate "activate-badge")');

    const second = elaborateProgram(printed, { prelude });
    expect(second.diagnostics).toEqual([]);
    expect(second.declarations[0]!.payload).toEqual(decl.payload);
  });

  test("supports :print hook returning a formatted Lisp string", () => {
    const preludeSrc = `
(type TagIR {:kind "Tag" :label String})

(form (tag label)
  :types {:label String}
  :ir TagIR
  :print (fn [ir] (str "(tag " "\\"" (get ir :label) "\\"" ")"))
  (let [v label] {:kind "Tag" :label v}))
`;
    const prelude = bootstrapFromSources(compiler, preludeSrc);
    const descriptors = prelude.descriptions.list();
    const elaborated = elaborateProgram('(tag "priority")', { prelude });
    expect(elaborated.diagnostics).toEqual([]);
    const decl = elaborated.declarations[0]!;
    const descriptor = prelude.descriptions.get(decl.formName)!;

    const expr = printFormSExpr(descriptor, decl.payload, descriptors);
    expect(expr._tag).toBe("List");
    expect(emitFormLisp(descriptor, decl.payload, descriptors)).toBe('(tag "priority")');
  });

  test("supports custom JS options.printers override by kind, form name, and hole type", () => {
    const preludeSrc = `
(type RuleIR {:kind "ComparisonRule" :fact String :operator String :value String})
(type RuleObj {:fact String :operator String :value String})
(type GateIR {:kind "Gate" :name Symbol :when RuleObj})

(form (rule fact operator value)
  :types {:fact String :operator String :value String}
  :ir RuleIR
  {:kind "ComparisonRule" :fact fact :operator operator :value value})

(form (gate name {:keys [when]})
  :types {:name (Declares GateDecl) :when RuleObj}
  :ir GateIR
  {:kind "Gate" :name name :when when})
`;
    const prelude = bootstrapFromSources(compiler, preludeSrc);
    const descriptors = prelude.descriptions.list();

    // 1. Override by IR kind returning a formatted Lisp string.
    const ruleDescriptor = prelude.descriptions.get("rule")!;
    const ruleIr = {
      kind: "ComparisonRule",
      fact: "job.site_type",
      operator: "=",
      value: "warehouse",
    };
    const kindOptions: EmitFormLispOptions = {
      printers: {
        ComparisonRule: (ir) => {
          const r = ir as typeof ruleIr;
          return `(${r.operator} ${r.fact} ${JSON.stringify(r.value)})`;
        },
      },
    };
    expect(emitFormLisp(ruleDescriptor, ruleIr, descriptors, kindOptions)).toBe(
      '(= job.site_type "warehouse")',
    );

    // 2. Override by descriptor name returning an SExpr directly.
    const synLoc = { start: 0, end: 0, line: 1, col: 1 };
    const nameOptions: EmitFormLispOptions = {
      printers: {
        rule: (ir) => {
          const r = ir as typeof ruleIr;
          return T.List(
            [
              T.Sym(r.operator, synLoc),
              T.Sym(r.fact, synLoc),
              T.Str(r.value, synLoc),
            ],
            synLoc,
          );
        },
      },
    };
    expect(emitFormLisp(ruleDescriptor, ruleIr, descriptors, nameOptions)).toBe(
      '(= job.site_type "warehouse")',
    );

    // 3. Override for a nested hole type inside an auto-inverted parent form.
    const gateDescriptor = prelude.descriptions.get("gate")!;
    const gateIr = {
      kind: "Gate",
      name: "warehouse-check",
      when: { fact: "job.site_type", operator: "=", value: "warehouse" },
    };
    const nestedOptions: EmitFormLispOptions = {
      printers: {
        RuleObj: (ir) => {
          const r = ir as { fact: string; operator: string; value: string };
          return `(${r.operator} ${r.fact} ${JSON.stringify(r.value)})`;
        },
      },
    };
    expect(emitFormLisp(gateDescriptor, gateIr, descriptors, nestedOptions)).toBe(
      '(gate warehouse-check :when (= job.site_type "warehouse"))',
    );
  });

  test("throws a clear error when neither :print nor auto-inversion applies", () => {
    const preludeSrc = `
(type ComputedIR {:kind "Computed" :label String})

(form (computed prefix suffix)
  :types {:prefix String :suffix String}
  :ir ComputedIR
  {:kind "Computed" :label (str prefix "-" suffix)})
`;
    const prelude = bootstrapFromSources(compiler, preludeSrc);
    const descriptors = prelude.descriptions.list();
    const elaborated = elaborateProgram('(computed "a" "b")', { prelude });
    expect(elaborated.diagnostics).toEqual([]);
    const decl = elaborated.declarations[0]!;
    const descriptor = prelude.descriptions.get(decl.formName)!;

    expect(() => emitFormLisp(descriptor, decl.payload, descriptors)).toThrow(
      /non-invertible executable lowering.*:print/,
    );
  });

  test("form-printer.ts has zero node:* imports (100% browser-safe)", () => {
    const printerPath = resolve(testDir, "../src/descriptor/form-printer.ts");
    const source = readFileSync(printerPath, "utf8");
    expect(source).not.toMatch(/["']node:/);
  });
});

test("inverts tagged options and nullable literals through typed form arguments", () => {
  const prelude = bootstrapFromSources("", `
    (type Selection {:choice (Option (Nullable String))})
    (form (selection x) :types {:x (Option (Nullable String))} :ir Selection {:choice x})`);
  const descriptor = prelude.descriptions.get("selection")!;
  for (const source of ['(selection None)', '(selection (Some nil))', '(selection (Some "Ada"))']) {
    const result = elaborateProgram(source,{prelude});
    expect(result.diagnostics).toEqual([]);
    expect(emitFormLisp(descriptor,result.declarations[0]!.payload,prelude.descriptions.list())).toBe(source);
  }
});
