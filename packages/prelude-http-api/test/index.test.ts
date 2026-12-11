import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { Effect } from "effect";
import { readFormaManifest } from "@forma-language/core/node";
import {
  HttpApiPreludeLayer,
  HttpApiPreludeService,
  bootstrapHttpApiPreludes,
  formaManifest,
  generateHttpApiProgram,
  httpApiExtension,
  httpApiPrelude,
  preludeSource,
} from "../src/index.js";

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const sampleProgram = `
(type UserId (Brand String))
(type User {:id UserId :name String})
(error UserNotFound {:id UserId} :status 404)
(service UserRepo (: find (-> UserId (Effect User [UserNotFound]))))

(: lookup (-> {:params {:id UserId}} (Effect User [UserNotFound] [UserRepo.find])))
(define lookup [request] (do! [user (UserRepo.find request.params.id)] user))

(api Shop
  (group users
    (endpoint get-user :get "/users/:id"
      :params {:id UserId} :success User :errors [UserNotFound])))
(handle Shop users (handler get-user lookup))
`;

describe("@forma-language/prelude-http-api", () => {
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
    expect(httpApiPrelude.sources["http-api.lisp"]).toBe(preludeSource);
    expect(httpApiPrelude.bootstrapOrder).toEqual(["http-api.lisp"]);
    expect(httpApiExtension.namespace).toBe("http-api");
  });

  test("bootstraps HttpApi prelude forms", () => {
    const prelude = bootstrapHttpApiPreludes();
    expect(prelude.descriptions.get("api")).toBeDefined();
    expect(prelude.descriptions.get("group")).toBeDefined();
    expect(prelude.descriptions.get("endpoint")).toBeDefined();
    expect(prelude.descriptions.get("handle")).toBeDefined();
  });

  test("generates valid TypeScript for an HttpApi program", () => {
    const result = generateHttpApiProgram(sampleProgram);
    expect(result.ok).toBe(true);
    expect(result.diagnostics).toEqual([]);
    expect(result.code).toContain("HttpApiEndpoint.get");
    expect(result.code).toContain("HttpApiBuilder");
  });

  test("injects and runs HttpApiPreludeService via HttpApiPreludeLayer", () => {
    const program = Effect.gen(function* () {
      const svc = yield* HttpApiPreludeService;
      const prelude = svc.bootstrap();
      const checked = svc.check(sampleProgram);
      const generated = svc.generate(sampleProgram);
      return { prelude, checked, generated };
    });
    const out = Effect.runSync(
      program.pipe(Effect.provide(HttpApiPreludeLayer)),
    );
    expect(out.prelude.descriptions.get("api")).toBeDefined();
    expect(out.checked.ok).toBe(true);
    expect(out.generated.ok).toBe(true);
    expect(out.generated.code).toContain("Shop");
  });
});
