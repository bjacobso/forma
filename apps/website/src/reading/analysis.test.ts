import { describe, expect, test } from "vitest";
import { analyze, definition, dispose, generated, inScope, inspect, references, rename, symbols } from "./analysis";
import { getSandboxTemplate, SANDBOX_TEMPLATES } from "../sandbox/templates";

const domain = `(export Order Missing)
(type Order {:id String})
(error Missing {:id String})`;
const rpc = `(import "./domain.lisp" [Order Missing])
(import "forma:effect/rpc" [rpc-group rpc])
(rpc-group Orders (rpc "Get" :payload {:id String} :success Order :error Missing))`;
const files = [{ id: "rpc.lisp", source: rpc }, { id: "domain.lisp", source: domain }];

describe("reading editor analysis across files", () => {
  test("types a file with the files it imports in scope, and sees edits to them", () => {
    expect(analyze(files, "rpc.lisp").diagnostics).toEqual([]);
    const renamed = files.map(file => file.id === "domain.lisp" ? { ...file, source: domain.replace("(type Order ", "(type Purchase ") } : file);
    expect(analyze(renamed, "rpc.lisp").diagnostics.map(d => d.message)).toContain("Unknown type Order");
  });

  test("reports an import of a name the other file does not export", () => {
    const source = rpc.replace("[Order Missing]", "[Order Missing Nope]");
    const codes = analyze([{ id: "rpc.lisp", source }, files[1]!], "rpc.lisp").diagnostics.map(d => d.code);
    expect(codes).toContain("module/private-export");
  });

  test("goes to a definition in another file, and from a form head to its prelude", () => {
    const toOrder = definition(files, "rpc.lisp", rpc.indexOf("Order :error"));
    expect(toOrder && { file: toOrder.file, text: domain.slice(toOrder.from, toOrder.to) }).toEqual({ file: "domain.lisp", text: "Order" });
    const toForm = definition(files, "rpc.lisp", rpc.indexOf("(rpc \"Get\"") + 1);
    expect(toForm?.file).toBe("forma:rpc.lisp");
    expect(toForm?.source?.slice(toForm.formFrom, toForm.formFrom + 11)).toBe("(form (rpc ");
  });

  test("finds references in every file that imports the definition, from either side", () => {
    const where = (offset: number, file = "rpc.lisp") =>
      references(files, file, offset).occurrences.map(o => `${o.file}:${o.role}:${(o.file === "rpc.lisp" ? rpc : domain).slice(o.from, o.to)}`);
    const expected = ["rpc.lisp:module:Order", "rpc.lisp:use:Order", "domain.lisp:module:Order", "domain.lisp:definition:Order"];
    expect(where(rpc.indexOf("Order :error"))).toEqual(expected);
    expect(where(domain.indexOf("Order {"), "domain.lisp")).toEqual(expected);
    // A prelude form head: its uses in the open files.
    expect(references(files, "rpc.lisp", rpc.indexOf("(rpc \"Get\"") + 1).occurrences.map(o => `${o.file}:${o.from}`)).toEqual([`rpc.lisp:${rpc.indexOf("(rpc \"Get\"") + 1}`]);
  });

  test("renames a definition, its uses, and the import and export lists that name it", () => {
    const result = rename(files, "rpc.lisp", rpc.indexOf("Order :error"), "Purchase");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const apply = (source: string, edits: readonly { from: number; to: number; insert: string }[] = []) =>
      [...edits].sort((a, b) => b.from - a.from).reduce((text, edit) => text.slice(0, edit.from) + edit.insert + text.slice(edit.to), source);
    const renamed = files.map(file => ({ ...file, source: apply(file.source, result.edits[file.id]) }));
    expect(renamed.map(file => /\bOrder\b/.test(file.source))).toEqual([false, false]);
    expect(analyze(renamed, "rpc.lisp").diagnostics).toEqual([]);
    expect(rename(files, "rpc.lisp", rpc.indexOf("Order :error"), "Missing")).toMatchObject({ ok: false });
  });

  test("lists each file's definitions with how often they are used", () => {
    const found = symbols(files).map(s => `${s.file}:${s.form}:${s.name}:${s.uses}`);
    expect(found).toEqual(["rpc.lisp:rpc-group:Orders:0", "domain.lisp:type:Order:1", "domain.lisp:error:Missing:1"]);
  });
});

describe("a playground's language definition and program", () => {
  const prelude = `(type ResearchIR {:kind "Research" :name Symbol :title String :cost Int})
(form (research name {:keys [title cost]})
  :types {:name (Declares Research) :title String :cost Int}
  :ir ResearchIR
  {:kind "Research" :name name :title title :cost cost})`;
  const program = "(macro (quick-research n)\n  `(research ~n :title \"x\" :cost 1))\n(quick-research foo)";

  test("checks a declaration the program's own macro produces, and keeps what it elaborates to", () => {
    inScope("playground", { preludes: "core", implicit: ["prelude.lisp"] });
    const analysis = analyze([{ id: "prelude.lisp", source: prelude }, { id: "example.lisp", source: program }], "example.lisp");
    inScope("");
    expect(analysis.diagnostics).toEqual([]);
    expect(analysis.declarations).toEqual([{ name: "foo", resultType: "Research", payload: { kind: "Research", name: "foo", title: "x", cost: 1 } }]);
  });
});

describe("how a selected form lowers", () => {
  const span = (source: string, start: string): [number, number] => {
    const from = source.indexOf(start);
    for (let index = from, depth = 0; index < source.length; index++) {
      if (source[index] === "(") depth++;
      if (source[index] === ")" && --depth === 0) return [from, index + 1];
    }
    throw new Error(start);
  };
  const entity = `(entity Counter
  :state {:count Int}
  :initial {:count 0}
  :storage :memory
  (command Increment :payload {:by Int} :success Int :delivery :volatile :update {:count (+ state.count by)} :reply state.count))`;
  const steps = (source: string, start: string) =>
    inspect([{ id: "main.lisp", source }], "main.lisp", ...span(source, start)).steps?.map(step => `${step.kind} ${step.label}`);

  test("a prelude form shows its IR record and the TypeScript generated from it", () => {
    expect(steps(entity, "(entity")).toEqual(["ir IR · ClusterEntityIR", "code TypeScript"]);
    const whole = inspect([{ id: "main.lisp", source: entity }], "main.lisp", ...span(entity, "(entity")).steps!;
    expect(whole[1]!.text).toContain("export const CounterLive");
  });

  test("a sub-form shows its own record in the parent's IR and the code it generates", () => {
    expect(steps(entity, "(command")).toEqual(["ir IR at /messages/0", "code TypeScript · counterIncrement"]);
    const rpc = `(rpc-group G (rpc "Get" :payload {:id String} :success String) (rpc "Put" :payload {:id String} :success String))`;
    expect(steps(rpc, "(rpc \"Put\"")).toEqual(["ir IR at /operations/1", "code TypeScript · G"]);
  });

  test("other forms expand one macro at a time, with the file's own macros in scope", () => {
    const source = `(macro (twice x) \`(do ~x ~x))\n(define f [x] (twice (when x (println "a"))))`;
    expect(steps(source, "(twice (when")).toEqual(["macro twice", "macro when", "macro when"]);
  });
});

describe("sandbox templates, package files, and effect-ui generation", () => {
  test("defines valid sandbox templates for all 8 prelude explorations", () => {
    expect(SANDBOX_TEMPLATES.map(t => t.id)).toEqual([
      "effect",
      "effect-ui",
      "effect-torch",
      "effect-pdf",
      "workflows",
      "ontology",
      "email",
      "clojure",
    ]);
    expect(getSandboxTemplate("unknown")).toBeUndefined();

    for (const template of SANDBOX_TEMPLATES) {
      expect(getSandboxTemplate(template.id)).toBe(template);
      const manifest = JSON.parse(template.formaJson) as { name: string; exports: Record<string, string>; dependencies: Record<string, string> };
      expect(manifest.name).toBeTruthy();
      expect(manifest.exports["."]).toBe(`./${template.defaultFile}`);
      for (const pkgName of Object.keys(template.packages)) {
        expect(manifest.dependencies[pkgName]).toBeTruthy();
      }
      expect(template.files.some(f => f.id === template.defaultFile)).toBe(true);
    }

    expect(getSandboxTemplate("effect")!.hasPreviewPortal).toBe(false);
    expect(getSandboxTemplate("effect-ui")!.hasPreviewPortal).toBe(true);
    expect(getSandboxTemplate("effect-torch")!.hasPreviewPortal).toBe(true);
    expect(getSandboxTemplate("effect-pdf")!.hasPreviewPortal).toBe(true);
    expect(getSandboxTemplate("workflows")!.hasPreviewPortal).toBe(true);
    expect(getSandboxTemplate("ontology")!.hasPreviewPortal).toBe(false);
    expect(getSandboxTemplate("email")!.hasPreviewPortal).toBe(false);
    expect(getSandboxTemplate("clojure")!.hasPreviewPortal).toBe(false);

    expect(getSandboxTemplate("effect")!.emitter).toBe("effect");
    expect(getSandboxTemplate("effect-ui")!.emitter).toBe("effect-ui");
    expect(getSandboxTemplate("effect-torch")!.emitter).toBeNull();
    expect(getSandboxTemplate("effect-pdf")!.emitter).toBeNull();
    expect(getSandboxTemplate("workflows")!.emitter).toBeNull();
    expect(getSandboxTemplate("ontology")!.emitter).toBeNull();
    expect(getSandboxTemplate("email")!.emitter).toBe("email");
    expect(getSandboxTemplate("clojure")!.emitter).toBeNull();
  });

  test.each([
    "effect",
    "effect-ui",
    "effect-torch",
    "effect-pdf",
    "workflows",
    "ontology",
    "email",
    "clojure",
  ] as const)("analyzes %s template and its mounted package files with zero errors", (templateId) => {
    const template = getSandboxTemplate(templateId)!;
    const scopeId = `sandbox-all-${templateId}`;
    inScope(scopeId, {
      preludes: template.preludes,
      packages: template.packages,
      ...(template.emitter ? { emitter: template.emitter } : {}),
    });
    try {
      const result = analyze(template.files, template.defaultFile);
      expect(result.diagnostics.filter(d => d.severity === "error")).toEqual([]);
      expect(result.typed.length).toBeGreaterThan(0);

      for (const [pkgName, entries] of Object.entries(template.packages)) {
        for (const [relPath, source] of Object.entries(entries)) {
          const pkgId = `pkg:${pkgName}/${relPath}`;
          const pkgResult = analyze(template.files, pkgId);
          expect(pkgResult.source).toBe(source);
          expect(pkgResult.diagnostics.filter(d => d.severity === "error")).toEqual([]);
        }
      }
    } finally {
      dispose(scopeId);
      inScope("");
    }
  }, 30_000);

  test("resolves go-to-definition into mounted package preludes and supports copy-on-write overrides", () => {
    const effectTemplate = getSandboxTemplate("effect")!;
    const rpcSample = `(rpc-group Orders (rpc "Get" :payload {:id String} :success String))`;
    const scopeId = "sandbox-pkg-test";
    inScope(scopeId, { preludes: effectTemplate.preludes, packages: effectTemplate.packages, emitter: "effect" });
    try {
      const files = [{ id: "src/rpc.lisp", source: rpcSample }];
      expect(analyze(files, "src/rpc.lisp").diagnostics).toEqual([]);

      // Go-to-definition on a prelude form head lands in the mounted package file.
      const loc = definition(files, "src/rpc.lisp", rpcSample.indexOf("(rpc \"Get\"") + 1);
      expect(loc?.file).toBe("pkg:@forma/effect/rpc.lisp");
      expect(loc?.source?.slice(loc.formFrom, loc.formFrom + 11)).toBe("(form (rpc ");

      // Opening and inspecting mounted package prelude files directly reports zero false errors.
      for (const relPath of Object.keys(effectTemplate.packages["@forma/effect"]!)) {
        const pkgId = `pkg:@forma/effect/${relPath}`;
        const pkgAnalysis = analyze(files, pkgId);
        expect(pkgAnalysis.source).toBe(effectTemplate.packages["@forma/effect"]![relPath]);
        expect(pkgAnalysis.diagnostics).toEqual([]);
        expect(pkgAnalysis.typed.length).toBeGreaterThan(0);
      }

      // Editing a copy of a package prelude surfaces real errors without false duplicate-form errors.
      const brokenPackages = {
        ...effectTemplate.packages,
        "@forma/effect": {
          ...effectTemplate.packages["@forma/effect"],
          "rpc.lisp": `${effectTemplate.packages["@forma/effect"]!["rpc.lisp"]}\n(define broken (+ 1 "nope"))\n`,
        },
      };
      inScope(scopeId, { preludes: effectTemplate.preludes, packages: brokenPackages, emitter: "effect" });
      const brokenCodes = analyze(files, "pkg:@forma/effect/rpc.lisp").diagnostics.map(d => d.code);
      expect(brokenCodes).toContain("typecheck/type-mismatch");
      expect(brokenCodes).not.toContain("elaborate/form-definition");

      // Copy-on-write override: adding a custom form to the package file takes effect immediately.
      const customForm = `\n(type PingIR {:kind "Ping" :name Symbol})\n(form (ping name) :types {:name Symbol} :ir PingIR {:kind "Ping" :name name})\n`;
      const overriddenPackages = {
        ...effectTemplate.packages,
        "@forma/effect": {
          ...effectTemplate.packages["@forma/effect"],
          "rpc.lisp": `${effectTemplate.packages["@forma/effect"]!["rpc.lisp"]}${customForm}`,
        },
      };
      inScope(scopeId, { preludes: effectTemplate.preludes, packages: overriddenPackages, emitter: "effect" });
      const withCustom = [{ id: "src/rpc.lisp", source: `${rpcSample}\n(ping health)` }];
      const afterOverride = analyze(withCustom, "src/rpc.lisp");
      expect(afterOverride.diagnostics).toEqual([]);
      expect(afterOverride.declarations.some(d => d.name === "health")).toBe(true);

      const pingLoc = definition(withCustom, "src/rpc.lisp", withCustom[0]!.source.indexOf("(ping health)") + 1);
      expect(pingLoc?.file).toBe("pkg:@forma/effect/rpc.lisp");
      expect(pingLoc?.source?.slice(pingLoc.from, pingLoc.to)).toBe("ping");
    } finally {
      dispose(scopeId);
      inScope("");
    }
  }, 30_000);

  test("resolves imports and go-to-definition into library package files", () => {
    const scopeId = "sandbox-lib-pkg-test";
    const packages = {
      "@acme/money": {
        "index.lisp": `(export Money)\n(type Money {:cents Int :currency String})`,
      },
    };
    const appSource = `(import "@acme/money" [Money])\n(: total (-> Money Int))\n(define total [m] (get m :cents))`;
    inScope(scopeId, { preludes: "effect", packages, emitter: "effect" });
    try {
      const files = [{ id: "src/app.lisp", source: appSource }];
      expect(analyze(files, "src/app.lisp").diagnostics).toEqual([]);

      const loc = definition(files, "src/app.lisp", appSource.indexOf("Money Int"));
      expect(loc?.file).toBe("pkg:@acme/money/index.lisp");
      expect(loc?.source?.slice(loc.from, loc.to)).toBe("Money");

      // Importing an unexported name from a mounted package reports module/private-export.
      const badImport = appSource.replace("[Money]", "[Money Secret]");
      const codes = analyze([{ id: "src/app.lisp", source: badImport }], "src/app.lisp").diagnostics.map(d => d.code);
      expect(codes).toContain("module/private-export");
    } finally {
      dispose(scopeId);
      inScope("");
    }
  });

  test("analyzes and generates real TypeScript for the effect-ui template", () => {
    const uiTemplate = getSandboxTemplate("effect-ui")!;
    const scopeId = "sandbox-effect-ui-test";
    inScope(scopeId, { preludes: uiTemplate.preludes, packages: uiTemplate.packages, emitter: "effect-ui" });
    try {
      const analysis = analyze(uiTemplate.files, uiTemplate.defaultFile);
      expect(analysis.diagnostics).toEqual([]);

      // Go-to-definition on an Elm form head lands in pkg:@forma/effect-ui/elm.lisp.
      const counterText = uiTemplate.files[0]!.source;
      const loc = definition(uiTemplate.files, uiTemplate.defaultFile, counterText.indexOf("(view [model]") + 1);
      expect(loc?.file).toBe("pkg:@forma/effect-ui/elm.lisp");
      expect(loc?.source?.slice(loc.formFrom, loc.formFrom + 12)).toBe("(form (view ");

      // generated() produces real Foldkit / Effect TypeScript.
      const out = generated(uiTemplate.files, uiTemplate.defaultFile);
      expect(out.ok).toBe(true);
      expect(out.code).toContain('import * as Command from "foldkit/command"');
      expect(out.code).toContain("export const init");
      expect(out.code).toContain("export const update");
      expect(out.code).toContain("export const view");
      expect(out.code).toContain("export const Counter");
      expect(out.chunks.length).toBeGreaterThan(0);
    } finally {
      dispose(scopeId);
      inScope("");
    }
  });

  test("elaborates IR, resolves definitions, and supports copy-on-write overrides for effect-torch", () => {
    const template = getSandboxTemplate("effect-torch")!;
    const scopeId = "sandbox-effect-torch-test";
    inScope(scopeId, { preludes: template.preludes, packages: template.packages });
    try {
      const analysis = analyze(template.files, template.defaultFile);
      expect(analysis.diagnostics).toEqual([]);
      expect(analysis.declarations.map(d => d.name)).toEqual(["BatchInput", "Hidden1", "Hidden2", "Logits", "DigitMLP"]);

      const src = template.files[0]!.source;
      const loc = definition(template.files, template.defaultFile, src.indexOf("(model DigitMLP") + 1);
      expect(loc?.file).toBe("pkg:@forma/effect-torch/torch.lisp");
      expect(loc?.source?.slice(loc.formFrom, loc.formFrom + 13)).toBe("(form (model ");

      // Copy-on-write override adding a custom optimizer form takes effect immediately.
      const extraForm = `\n(type OptimizerIR {:kind "Optimizer" :name Symbol :lr Float})\n(form (optimizer name {:keys [lr]}) :types {:name (Declares OptimizerDef) :lr Float} :ir OptimizerIR {:kind "Optimizer" :name name :lr lr})\n`;
      const overridden = {
        ...template.packages,
        "@forma/effect-torch": {
          "torch.lisp": `${template.packages["@forma/effect-torch"]!["torch.lisp"]}${extraForm}`,
        },
      };
      inScope(scopeId, { preludes: template.preludes, packages: overridden });
      const updatedFiles = [{ id: template.defaultFile, source: `${src}\n(optimizer Adam :lr 0.001)\n` }];
      const after = analyze(updatedFiles, template.defaultFile);
      expect(after.diagnostics).toEqual([]);
      expect(after.declarations.some(d => d.name === "Adam")).toBe(true);
    } finally {
      dispose(scopeId);
      inScope("");
    }
  });

  test("elaborates IR, resolves definitions, and supports copy-on-write overrides for effect-pdf", () => {
    const template = getSandboxTemplate("effect-pdf")!;
    const scopeId = "sandbox-effect-pdf-test";
    inScope(scopeId, { preludes: template.preludes, packages: template.packages });
    try {
      const analysis = analyze(template.files, template.defaultFile);
      expect(analysis.diagnostics).toEqual([]);
      expect(analysis.declarations.map(d => d.name)).toEqual(["LineItems", "BillTo", "Charges", "Totals", "InvoicePage", "CustomerInvoice"]);

      const src = template.files[0]!.source;
      const loc = definition(template.files, template.defaultFile, src.indexOf("(document CustomerInvoice") + 1);
      expect(loc?.file).toBe("pkg:@forma/effect-pdf/pdf.lisp");
      expect(loc?.source?.slice(loc.formFrom, loc.formFrom + 16)).toBe("(form (document ");

      const extraForm = `\n(type FooterIR {:kind "Footer" :name Symbol :text String})\n(form (footer name {:keys [text]}) :types {:name (Declares FooterDef) :text String} :ir FooterIR {:kind "Footer" :name name :text text})\n`;
      const overridden = {
        ...template.packages,
        "@forma/effect-pdf": {
          "pdf.lisp": `${template.packages["@forma/effect-pdf"]!["pdf.lisp"]}${extraForm}`,
        },
      };
      inScope(scopeId, { preludes: template.preludes, packages: overridden });
      const updatedFiles = [{ id: template.defaultFile, source: `${src}\n(footer Legal :text "Net 30")\n` }];
      const after = analyze(updatedFiles, template.defaultFile);
      expect(after.diagnostics).toEqual([]);
      expect(after.declarations.some(d => d.name === "Legal")).toBe(true);
    } finally {
      dispose(scopeId);
      inScope("");
    }
  });

  test("elaborates IR, checks Effect contracts, and supports copy-on-write overrides for workflows", () => {
    const template = getSandboxTemplate("workflows")!;
    const scopeId = "sandbox-workflows-test";
    inScope(scopeId, { preludes: template.preludes, packages: template.packages });
    try {
      const analysis = analyze(template.files, template.defaultFile);
      expect(analysis.diagnostics).toEqual([]);
      expect(analysis.declarations.map(d => d.name)).toEqual([
        "RefundRequested",
        "IssueStripeRefund",
        "NotifyOpsSlack",
        "StripeRefundFlow",
      ]);

      const src = template.files[0]!.source;
      const loc = definition(template.files, template.defaultFile, src.indexOf("(workflow StripeRefundFlow") + 1);
      expect(loc?.file).toBe("pkg:@forma/workflows/workflows.lisp");
      expect(loc?.source?.slice(loc.formFrom, loc.formFrom + 16)).toBe("(form (workflow ");

      const extraForm = `\n(type AlertIR {:kind "Alert" :name Symbol :channel String})\n(form (alert name {:keys [channel]}) :types {:name (Declares AlertDef) :channel String} :ir AlertIR {:kind "Alert" :name name :channel channel})\n`;
      const overridden = {
        ...template.packages,
        "@forma/workflows": {
          "workflows.lisp": `${template.packages["@forma/workflows"]!["workflows.lisp"]}${extraForm}`,
        },
      };
      inScope(scopeId, { preludes: template.preludes, packages: overridden });
      const updatedFiles = [{ id: template.defaultFile, source: `${src}\n(alert OpsPager :channel "#billing-alerts")\n` }];
      const after = analyze(updatedFiles, template.defaultFile);
      expect(after.diagnostics).toEqual([]);
      expect(after.declarations.some(d => d.name === "OpsPager")).toBe(true);
    } finally {
      dispose(scopeId);
      inScope("");
    }
  });

  test("elaborates CRM entities and query and resolves definitions for ontology", () => {
    const template = getSandboxTemplate("ontology")!;
    const scopeId = "sandbox-ontology-test";
    inScope(scopeId, { preludes: template.preludes, packages: template.packages });
    try {
      const analysis = analyze(template.files, template.defaultFile);
      expect(analysis.diagnostics).toEqual([]);
      expect(analysis.declarations.some(d => d.name === "Account")).toBe(true);
      expect(analysis.declarations.some(d => d.name === "Opportunity")).toBe(true);
      expect(analysis.declarations.some(d => d.name === "open-enterprise-deals")).toBe(true);

      const src = template.files[0]!.source;
      const loc = definition(template.files, template.defaultFile, src.indexOf("(query open-enterprise-deals") + 1);
      expect(loc?.file).toBe("pkg:@forma/ontology/ontology.lisp");
      expect(loc?.source?.slice(loc.formFrom, loc.formFrom + 13)).toBe("(form (query ");

      // Harmless copy-on-write comment edit on @forma/ontology/ontology.lisp reports 0 errors.
      const commentedPackages = {
        ...template.packages,
        "@forma/ontology": {
          "ontology.lisp": `; cow-verify\n${template.packages["@forma/ontology"]!["ontology.lisp"]}`,
        },
      };
      inScope(scopeId, { preludes: template.preludes, packages: commentedPackages });
      expect(analyze(template.files, "pkg:@forma/ontology/ontology.lisp").diagnostics).toEqual([]);

      // Copy-on-write override adding a custom form to @forma/ontology/ontology.lisp takes effect immediately.
      const extraForm = `\n(type MetricIR {:kind "Metric" :name Symbol :unit String})\n(form (metric name {:keys [unit]}) :types {:name (Declares MetricDef) :unit String} :ir MetricIR {:kind "Metric" :name name :unit unit})\n`;
      const overridden = {
        ...template.packages,
        "@forma/ontology": {
          "ontology.lisp": `${template.packages["@forma/ontology"]!["ontology.lisp"]}${extraForm}`,
        },
      };
      inScope(scopeId, { preludes: template.preludes, packages: overridden });
      const after = analyze([{ id: template.defaultFile, source: `${src}\n(metric PipelineArr :unit "USD")\n` }], template.defaultFile);
      expect(after.diagnostics).toEqual([]);
      expect(after.declarations.some(d => d.name === "PipelineArr")).toBe(true);
    } finally {
      dispose(scopeId);
      inScope("");
    }
  }, 30_000);

  test("analyzes and generates real Effect TypeScript for the email template", () => {
    const template = getSandboxTemplate("email")!;
    const scopeId = "sandbox-email-test";
    inScope(scopeId, { preludes: template.preludes, packages: template.packages, emitter: "email" });
    try {
      const analysis = analyze(template.files, template.defaultFile);
      expect(analysis.diagnostics).toEqual([]);

      const src = template.files[0]!.source;
      const loc = definition(template.files, template.defaultFile, src.indexOf('(rule "launch-warmup-3"') + 1);
      expect(loc?.file).toBe("pkg:@forma/email/email.lisp");
      expect(loc?.source?.slice(loc.formFrom, loc.formFrom + 12)).toBe("(form (rule ");

      const out = generated(template.files, template.defaultFile);
      expect(out.ok).toBe(true);
      expect(out.code).toContain("EmailContact");
      expect(out.code).toContain("EmailDecision");
      expect(out.code).toContain("launchWarmup3");
      expect(out.chunks.length).toBeGreaterThan(0);

      // Harmless copy-on-write comment edit on @forma/email/email.lisp reports 0 false errors,
      // while a real type error in the edited copy still surfaces.
      const commentedPackages = {
        ...template.packages,
        "@forma/email": {
          "email.lisp": `; cow-verify\n${template.packages["@forma/email"]!["email.lisp"]}`,
        },
      };
      inScope(scopeId, { preludes: template.preludes, packages: commentedPackages, emitter: "email" });
      expect(analyze(template.files, "pkg:@forma/email/email.lisp").diagnostics).toEqual([]);

      const brokenPackages = {
        ...template.packages,
        "@forma/email": {
          "email.lisp": `${template.packages["@forma/email"]!["email.lisp"]}\n(define broken (+ 1 "nope"))\n`,
        },
      };
      inScope(scopeId, { preludes: template.preludes, packages: brokenPackages, emitter: "email" });
      expect(analyze(template.files, "pkg:@forma/email/email.lisp").diagnostics.map(d => d.code)).toContain("typecheck/type-mismatch");
    } finally {
      dispose(scopeId);
      inScope("");
    }
  });

  test("analyzes clojure spellings template and supports copy-on-write macro overrides", () => {
    const template = getSandboxTemplate("clojure")!;
    const scopeId = "sandbox-clojure-test";
    inScope(scopeId, { preludes: template.preludes, packages: template.packages });
    try {
      const analysis = analyze(template.files, template.defaultFile);
      expect(analysis.diagnostics).toEqual([]);

      // Copy-on-write override adding a new exported macro to @forma/clojure/index.lisp.
      const baseIndex = template.packages["@forma/clojure"]!["index.lisp"]!;
      const extendedIndex = baseIndex
        .replace("(export def defn defn- if-let when-let if-not when-not comment -> ->>)", "(export def defn defn- if-let when-let if-not when-not comment -> ->> inc)")
        + "\n(macro (inc x) `(+ ~x 1))\n";
      const overridden = {
        ...template.packages,
        "@forma/clojure": {
          ...template.packages["@forma/clojure"],
          "index.lisp": extendedIndex,
        },
      };
      inScope(scopeId, { preludes: template.preludes, packages: overridden });
      const src = template.files[0]!.source
        .replace("[def defn defn- if-let if-not ->]", "[def defn defn- if-let if-not -> inc]")
        + "\n(def next-shipping (inc flat-shipping))\n";
      const after = analyze([{ id: template.defaultFile, source: src }], template.defaultFile);
      expect(after.diagnostics).toEqual([]);
    } finally {
      dispose(scopeId);
      inScope("");
    }
  });
});
