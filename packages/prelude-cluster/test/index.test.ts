import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { Effect } from "effect";
import { readFormaManifest } from "@forma-language/core/node";
import {
  ClusterPreludeLayer,
  ClusterPreludeService,
  bootstrapClusterPreludes,
  clusterExtension,
  clusterPrelude,
  formaManifest,
  generateClusterProgram,
  preludeSource,
} from "../src/index.js";

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const sampleProgram = `
(type Amount (Int :min 1 :max 1000))
(type Deposit {:key String :amount Amount})
(error InsufficientFunds {:balance Int :requested Amount})

(entity Account
  :state {:balance Int}
  :initial {:balance 0}
  :storage :memory
  :accept-state-loss true
  :max-idle "5 minutes"

  (command Deposit :payload Deposit :success Int
    :delivery :persisted :dedupe-by :key
    :update {:balance (+ state.balance amount)}
    :reply state.balance)

  (command Withdraw :payload {:key String :amount Amount}
    :success Int :error InsufficientFunds
    :delivery :persisted :dedupe-by :key
    :guard (<= amount state.balance)
    :reject (InsufficientFunds {:balance state.balance :requested amount})
    :update {:balance (- state.balance amount)}
    :reply state.balance)

  (query Balance :success Int :reply state.balance))
`;

describe("@forma-language/prelude-cluster", () => {
  test("forma.json matches manifest and embedded prelude source", () => {
    const diskManifest = JSON.parse(
      readFileSync(new URL("../forma.json", import.meta.url), "utf8"),
    );
    expect(diskManifest).toEqual(formaManifest);
    expect(readFormaManifest(packageDir)).toEqual(formaManifest);
    const diskPrelude = readFileSync(
      new URL("../src/prelude.lisp", import.meta.url),
      "utf8",
    );
    expect(preludeSource).toBe(diskPrelude);
    expect(clusterPrelude.sources["cluster.lisp"]).toBe(preludeSource);
    expect(clusterPrelude.bootstrapOrder).toEqual(["cluster.lisp"]);
    expect(clusterExtension.namespace).toBe("cluster");
  });

  test("bootstraps Cluster prelude forms", () => {
    const prelude = bootstrapClusterPreludes();
    expect(prelude.descriptions.get("entity")).toBeDefined();
    expect(prelude.descriptions.get("command")).toBeDefined();
    expect(prelude.descriptions.get("query")).toBeDefined();
  });

  test("generates valid TypeScript for a Cluster entity", () => {
    const result = generateClusterProgram(sampleProgram);
    expect(result.ok).toBe(true);
    expect(result.diagnostics).toEqual([]);
    expect(result.code).toContain("Entity.make");
    expect(result.code).toContain("AccountLive");
  });

  test("injects and runs ClusterPreludeService via ClusterPreludeLayer", () => {
    const program = Effect.gen(function* () {
      const svc = yield* ClusterPreludeService;
      const prelude = svc.bootstrap();
      const checked = svc.check(sampleProgram);
      const generated = svc.generate(sampleProgram);
      return { prelude, checked, generated };
    });
    const out = Effect.runSync(
      program.pipe(Effect.provide(ClusterPreludeLayer)),
    );
    expect(out.prelude.descriptions.get("entity")).toBeDefined();
    expect(out.checked.ok).toBe(true);
    expect(out.generated.ok).toBe(true);
    expect(out.generated.code).toContain("Account");
  });
});
