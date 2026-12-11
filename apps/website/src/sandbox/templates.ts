import { bundledModuleSources } from "@forma-language/core/modules";
import { preludeSources } from "@forma-language/core/preludes";
import { ordersSource } from "../effectPageSources";
import { counterSource } from "../elmPageSources";
import type { PackageFiles, PreludeStack, ReadingEmitter, SourceFile } from "../reading/protocol";
import { clojurePipelineStarter, emailWarmupStarter, ontologyCrmStarter } from "./templates/bundled";
import { effectPdfPrelude, effectPdfStarter } from "./templates/effectPdf";
import { effectTorchPrelude, effectTorchStarter } from "./templates/effectTorch";
import { workflowsPrelude, workflowsStarter } from "./templates/workflows";

export type SandboxTemplateId =
  | "effect"
  | "effect-ui"
  | "effect-torch"
  | "effect-pdf"
  | "workflows"
  | "ontology"
  | "email"
  | "clojure";

export interface SandboxTemplate {
  readonly id: SandboxTemplateId;
  readonly title: string;
  readonly description: string;
  readonly preludes: PreludeStack;
  readonly formaJson: string;
  readonly files: readonly SourceFile[];
  readonly packages: PackageFiles;
  readonly defaultFile: string;
  readonly emitter: ReadingEmitter | null;
  readonly hasPreviewPortal: boolean;
}

function makeFormaJson(name: string, entry: string, pkgName: string): string {
  return JSON.stringify(
    {
      name,
      version: "0.1.0",
      exports: {
        ".": `./${entry}`,
      },
      dependencies: {
        [pkgName]: "workspace:*",
      },
    },
    null,
    2,
  );
}

export const SANDBOX_TEMPLATES: readonly SandboxTemplate[] = [
  {
    id: "effect",
    title: "Effect Service",
    description:
      "Typed Effect services, closed error unions, and Effect 4 TypeScript generation with RPC, HTTP API, and Cluster forms.",
    preludes: "effect",
    formaJson: makeFormaJson("orders-sandbox", "src/orders.lisp", "@forma/effect"),
    files: [{ id: "src/orders.lisp", source: ordersSource }],
    packages: {
      "@forma/effect": {
        "rpc.lisp": preludeSources["rpc.lisp"],
        "http-api.lisp": preludeSources["http-api.lisp"],
        "cluster.lisp": preludeSources["cluster.lisp"],
      },
    },
    defaultFile: "src/orders.lisp",
    emitter: "effect",
    hasPreviewPortal: false,
  },
  {
    id: "effect-ui",
    title: "Effect UI",
    description:
      "Pure Elm-architecture UI on Effect: exhaustive updates, typed command recovery, and live Foldkit TypeScript generation.",
    preludes: "elm",
    formaJson: makeFormaJson("counter-sandbox", "src/counter.lisp", "@forma/effect-ui"),
    files: [{ id: "src/counter.lisp", source: counterSource }],
    packages: {
      "@forma/effect-ui": {
        "elm.lisp": preludeSources["elm.lisp"],
      },
    },
    defaultFile: "src/counter.lisp",
    emitter: "effect-ui",
    hasPreviewPortal: true,
  },
  {
    id: "effect-torch",
    title: "Effect Torch",
    description:
      "Declarative tensor, layer, and model graph forms targeting @effect-torch/core with checked shapes, dtypes, and typed IR.",
    preludes: "core",
    formaJson: makeFormaJson("mlp-sandbox", "src/mlp.lisp", "@forma/effect-torch"),
    files: [{ id: "src/mlp.lisp", source: effectTorchStarter }],
    packages: {
      "@forma/effect-torch": {
        "torch.lisp": effectTorchPrelude,
      },
    },
    defaultFile: "src/mlp.lisp",
    emitter: null,
    hasPreviewPortal: true,
  },
  {
    id: "effect-pdf",
    title: "Effect PDF",
    description:
      "Declarative typed PDF document templates (document, page, section, table) with checked data bindings and typed IR.",
    preludes: "core",
    formaJson: makeFormaJson("invoice-sandbox", "src/invoice.lisp", "@forma/effect-pdf"),
    files: [{ id: "src/invoice.lisp", source: effectPdfStarter }],
    packages: {
      "@forma/effect-pdf": {
        "pdf.lisp": effectPdfPrelude,
      },
    },
    defaultFile: "src/invoice.lisp",
    emitter: null,
    hasPreviewPortal: true,
  },
  {
    id: "workflows",
    title: "Workflows",
    description:
      "Typed automation workflows with trigger, step, and workflow forms enforcing closed capability and error contracts.",
    preludes: "core",
    formaJson: makeFormaJson("refund-flow-sandbox", "src/refund-flow.lisp", "@forma/workflows"),
    files: [{ id: "src/refund-flow.lisp", source: workflowsStarter }],
    packages: {
      "@forma/workflows": {
        "workflows.lisp": workflowsPrelude,
      },
    },
    defaultFile: "src/refund-flow.lisp",
    emitter: null,
    hasPreviewPortal: true,
  },
  {
    id: "ontology",
    title: "Ontology",
    description:
      "Pure-IR domain modeling with entities, relations, seed records, links, and checked queries using @forma/ontology.",
    preludes: "ontology",
    formaJson: makeFormaJson("crm-sandbox", "src/crm.lisp", "@forma/ontology"),
    files: [{ id: "src/crm.lisp", source: ontologyCrmStarter }],
    packages: {
      "@forma/ontology": {
        "ontology.lisp": preludeSources["ontology.lisp"],
      },
    },
    defaultFile: "src/crm.lisp",
    emitter: null,
    hasPreviewPortal: false,
  },
  {
    id: "email",
    title: "Email Automation",
    description:
      "Typed email campaign rules with checked lanes, decisions, predicates, and live Effect TypeScript generation.",
    preludes: "email",
    formaJson: makeFormaJson("warmup-sandbox", "src/warmup.lisp", "@forma/email"),
    files: [{ id: "src/warmup.lisp", source: emailWarmupStarter }],
    packages: {
      "@forma/email": {
        "email.lisp": preludeSources["email.lisp"],
      },
    },
    defaultFile: "src/warmup.lisp",
    emitter: "email",
    hasPreviewPortal: false,
  },
  {
    id: "clojure",
    title: "Clojure Spellings",
    description:
      "Clojure macro spellings (def, defn, if-let, if-not, ->) over Forma's Hindley-Milner types and Option semantics.",
    preludes: "core",
    formaJson: makeFormaJson("pipeline-sandbox", "src/pipeline.lisp", "@forma/clojure"),
    files: [{ id: "src/pipeline.lisp", source: clojurePipelineStarter }],
    packages: {
      "@forma/clojure": {
        "index.lisp": bundledModuleSources["clojure"],
        "kernel.lisp": bundledModuleSources["kernel"],
      },
    },
    defaultFile: "src/pipeline.lisp",
    emitter: null,
    hasPreviewPortal: false,
  },
];

export function getSandboxTemplate(id: string): SandboxTemplate | undefined {
  return SANDBOX_TEMPLATES.find(template => template.id === id);
}
