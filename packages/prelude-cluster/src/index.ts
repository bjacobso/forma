import {
  bootstrapClusterPreludes,
  clusterExtension,
  generateClusterProgram,
  type ClusterProgramResult,
} from "./cluster.js";
import {
  ClusterPreludeLayer,
  ClusterPreludeService,
  type ClusterPreludeServiceShape,
} from "./layer.js";
import { preludeSource } from "./prelude-source.js";

export { preludeSource } from "./prelude-source.js";
export {
  bootstrapClusterPreludes,
  clusterExtension,
  generateClusterProgram,
  type ClusterProgramResult,
};
export {
  ClusterPreludeLayer,
  ClusterPreludeService,
  type ClusterPreludeServiceShape,
};

export const formaManifest = {
  name: "@forma-language/prelude-cluster",
  version: "0.3.0",
  exports: {
    ".": "./src/prelude.lisp",
  },
  prelude: "./src/prelude.lisp",
} as const;

export const clusterPrelude = {
  name: "@forma-language/prelude-cluster",
  slug: "cluster",
  version: "0.3.0",
  description:
    "Stateful cluster entities, commands, and queries prelude targeting Effect 4 Cluster.",
  formaManifest,
  sources: {
    "cluster.lisp": preludeSource,
  },
  bootstrapOrder: ["cluster.lisp"] as const,
  layer: ClusterPreludeLayer,
  generate: generateClusterProgram,
} as const;
