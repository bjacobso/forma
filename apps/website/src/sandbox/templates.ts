import { preludeSources } from "@formalang/ts/preludes";
import { ordersSource } from "../effectPageSources";
import { counterSource } from "../elmPageSources";
import type { PackageFiles, PreludeStack, SourceFile } from "../reading/protocol";

export type SandboxTemplateId = "effect" | "effect-ui";

export interface SandboxTemplate {
  readonly id: SandboxTemplateId;
  readonly title: string;
  readonly description: string;
  readonly preludes: PreludeStack;
  readonly formaJson: string;
  readonly files: readonly SourceFile[];
  readonly packages: PackageFiles;
  readonly defaultFile: string;
  readonly emitter: "effect" | "effect-ui" | null;
  readonly hasPreviewPortal: boolean;
}

const effectFormaJson = JSON.stringify(
  {
    name: "orders-sandbox",
    version: "0.1.0",
    exports: {
      ".": "./src/orders.lisp",
    },
    dependencies: {
      "@forma/effect": "workspace:*",
    },
  },
  null,
  2,
);

const effectUiFormaJson = JSON.stringify(
  {
    name: "counter-sandbox",
    version: "0.1.0",
    exports: {
      ".": "./src/counter.lisp",
    },
    dependencies: {
      "@forma/effect-ui": "workspace:*",
    },
  },
  null,
  2,
);

export const SANDBOX_TEMPLATES: readonly SandboxTemplate[] = [
  {
    id: "effect",
    title: "Effect Service",
    description:
      "Typed Effect services, closed error unions, and Effect 4 TypeScript generation with RPC, HTTP API, and Cluster forms.",
    preludes: "effect",
    formaJson: effectFormaJson,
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
    formaJson: effectUiFormaJson,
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
];

export function getSandboxTemplate(id: string): SandboxTemplate | undefined {
  return SANDBOX_TEMPLATES.find(template => template.id === id);
}
