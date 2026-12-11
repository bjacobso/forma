import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { Effect } from "effect";
import { readFormaManifest } from "@forma-language/core/node";
import {
  RpcPreludeLayer,
  RpcPreludeService,
  bootstrapRpcPreludes,
  formaManifest,
  generateRpcProgram,
  preludeSource,
  rpcExtension,
  rpcPrelude,
} from "../src/index.js";

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const sampleProgram = `
(type Amount (Int :min 1 :max 9))
(type Request {:amount Amount})
(error Rejected {:amount Amount})
(rpc-group Arithmetic
  (rpc "Double" :payload Request :success Int :error Rejected)
  (rpc "Label" :payload {:name String} :success String))
`;

describe("@forma-language/prelude-rpc", () => {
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
    expect(rpcPrelude.sources["rpc.lisp"]).toBe(preludeSource);
    expect(rpcPrelude.bootstrapOrder).toEqual(["rpc.lisp"]);
    expect(rpcExtension.namespace).toBe("rpc");
  });

  test("bootstraps RPC prelude forms", () => {
    const prelude = bootstrapRpcPreludes();
    expect(prelude.descriptions.get("rpc-group")).toBeDefined();
    expect(prelude.descriptions.get("rpc")).toBeDefined();
  });

  test("generates valid TypeScript for an RPC group", () => {
    const result = generateRpcProgram(sampleProgram);
    expect(result.ok).toBe(true);
    expect(result.diagnostics).toEqual([]);
    expect(result.code).toContain("RpcGroup.make");
    expect(result.code).toContain("Rpc.make");
  });

  test("injects and runs RpcPreludeService via RpcPreludeLayer", () => {
    const program = Effect.gen(function* () {
      const svc = yield* RpcPreludeService;
      const prelude = svc.bootstrap();
      const checked = svc.check(sampleProgram);
      const generated = svc.generate(sampleProgram);
      return { prelude, checked, generated };
    });
    const out = Effect.runSync(program.pipe(Effect.provide(RpcPreludeLayer)));
    expect(out.prelude.descriptions.get("rpc-group")).toBeDefined();
    expect(out.checked.ok).toBe(true);
    expect(out.generated.ok).toBe(true);
    expect(out.generated.code).toContain("Arithmetic");
  });
});
