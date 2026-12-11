import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  OntologyPreludeLayer,
  OntologyPreludeService,
  bootstrapOntologyPreludes,
  elaborateOntology,
  elaborateSources,
  formaManifest,
  ontologyBootstrapOrder,
  ontologyPrelude,
  ontologySources,
  type OntologyPreludeName,
} from "../src/index.js";

const packageRoot = resolve(import.meta.dirname, "..");

const sampleOntology = `
(entity Customer
  {:name String
   :email (String :indexed true)}
  :doc "A customer account.")

(entity Order
  {:customer (Id Customer)
   :total Int})

(relation placed-by Order Customer {:at Int})

(query customer-orders :from Order :select [customer total])
`;

describe("@forma-language/prelude-ontology", () => {
  it("keeps forma.json and embedded sources in sync with src/*.lisp files", () => {
    const diskManifest = JSON.parse(
      readFileSync(resolve(packageRoot, "forma.json"), "utf8"),
    );
    expect(diskManifest).toEqual(formaManifest);

    for (const [exportKey, relPath] of Object.entries(formaManifest.exports)) {
      expect(exportKey.startsWith(".")).toBe(true);
      const diskSource = readFileSync(resolve(packageRoot, relPath), "utf8");
      const fileName = relPath.replace("./src/", "") as OntologyPreludeName;
      expect(ontologySources[fileName]).toBe(diskSource);
    }

    for (const fileName of Object.keys(ontologySources) as OntologyPreludeName[]) {
      const diskSource = readFileSync(
        resolve(packageRoot, "src", fileName),
        "utf8",
      );
      expect(ontologySources[fileName]).toBe(diskSource);
    }

    expect(ontologyBootstrapOrder).toEqual([
      "ontology.lisp",
      "ui.lisp",
      "viewspec.lisp",
    ]);
  });

  it("bootstraps ontology descriptors and elaboration hooks", () => {
    const bootstrapped = bootstrapOntologyPreludes();
    expect(bootstrapped.descriptions.get("entity")).toBeDefined();
    expect(bootstrapped.descriptions.get("relation")).toBeDefined();
    expect(bootstrapped.descriptions.get("query")).toBeDefined();
    expect(bootstrapped.descriptions.get("workspace")).toBeDefined();
  });

  it("elaborates valid ontology programs and reports unknown entity references", () => {
    const okResult = elaborateOntology(sampleOntology, {
      sourceId: "commerce.lisp",
    });
    expect(okResult.diagnostics).toEqual([]);
    expect(okResult.ok).toBe(true);
    expect(okResult.model.entities.map((e) => e.name)).toEqual([
      "Customer",
      "Order",
    ]);
    expect(okResult.model.relations.map((r) => r.name)).toEqual(["placed-by"]);
    expect(okResult.model.queries.map((q) => q.name)).toEqual([
      "customer-orders",
    ]);

    const rawResult = elaborateSources([
      { sourceId: "commerce.lisp", source: sampleOntology },
    ]);
    expect(rawResult.ok).toBe(true);
    expect(rawResult.declarations.length).toBe(4);

    const invalidResult = elaborateOntology(`
      (query broken-query :from MissingEntity :select [id])
    `);
    expect(invalidResult.ok).toBe(false);
    expect(
      invalidResult.diagnostics.some(
        (d) => d.code === "elaborate/hole-type" && d.message.includes("MissingEntity"),
      ),
    ).toBe(true);
  });

  it("injects OntologyPreludeService via OntologyPreludeLayer", () => {
    const program = Effect.gen(function* () {
      const service = yield* OntologyPreludeService;
      const prelude = yield* service.bootstrap();
      const elaborated = yield* service.elaborateOntology(sampleOntology, {
        prelude,
        sourceId: "layer.lisp",
      });
      const raw = yield* service.elaborateSources(
        [{ sourceId: "layer.lisp", source: sampleOntology }],
        { prelude },
      );
      return {
        hasEntityForm: prelude.descriptions.get("entity") !== undefined,
        entityCount: elaborated.model.entities.length,
        rawCount: raw.declarations.length,
      };
    });

    const result = Effect.runSync(
      program.pipe(Effect.provide(OntologyPreludeLayer)),
    );
    expect(result).toEqual({
      hasEntityForm: true,
      entityCount: 2,
      rawCount: 4,
    });
  });

  it("exports a FormaPreludePackage-shaped ontologyPrelude descriptor", () => {
    expect(ontologyPrelude.name).toBe("@forma-language/prelude-ontology");
    expect(ontologyPrelude.slug).toBe("ontology");
    expect(ontologyPrelude.version).toBe("0.3.0");
    expect(ontologyPrelude.formaManifest).toEqual(formaManifest);
    expect(ontologyPrelude.sources).toBe(ontologySources);
    expect(ontologyPrelude.bootstrapOrder).toEqual(ontologyBootstrapOrder);
    expect(ontologyPrelude.layer).toBe(OntologyPreludeLayer);
  });
});
