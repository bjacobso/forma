import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { Effect } from "effect";
import { readFormaManifest } from "@forma-language/core/node";
import {
  ElmPreludeLayer,
  ElmPreludeService,
  bootstrapElmPreludes,
  elmPrelude,
  formaManifest,
  generateElmProgram,
  preludeSource,
} from "../src/index.js";

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const sampleProgram = `
(type Model {:count Int})
(msg Increment Decrement)

(update [model message]
  Increment (with (assoc model :count (+ model.count 1)))
  Decrement (with (assoc model :count (- model.count 1))))

(view [model]
  [:div {:class "counter"}
    [:button {:on-click Decrement} "-"]
    [:span (str model.count)]
    [:button {:on-click Increment} "+"]])

(app Counter :model Model
  :init (with (Model {:count 0})))
`;

describe("@forma-language/prelude-elm", () => {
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
    expect(elmPrelude.sources["elm.lisp"]).toBe(preludeSource);
    expect(elmPrelude.bootstrapOrder).toEqual(["elm.lisp"]);
  });

  test("bootstraps Elm prelude forms", () => {
    const prelude = bootstrapElmPreludes();
    expect(prelude.descriptions.get("app")).toBeDefined();
    expect(prelude.descriptions.get("msg")).toBeDefined();
    expect(prelude.descriptions.get("update")).toBeDefined();
    expect(prelude.descriptions.get("view")).toBeDefined();
  });

  test("generates valid TypeScript for an Elm application", () => {
    const result = generateElmProgram(sampleProgram);
    expect(result.ok).toBe(true);
    expect(result.diagnostics).toEqual([]);
    expect(result.code).toContain("export const init");
    expect(result.code).toContain("export const update");
    expect(result.code).toContain("export const view");
  });

  test("injects and runs ElmPreludeService via ElmPreludeLayer", () => {
    const program = Effect.gen(function* () {
      const svc = yield* ElmPreludeService;
      const prelude = svc.bootstrap();
      const checked = svc.check(sampleProgram);
      const generated = svc.generate(sampleProgram);
      return { prelude, checked, generated };
    });
    const out = Effect.runSync(program.pipe(Effect.provide(ElmPreludeLayer)));
    expect(out.prelude.descriptions.get("app")).toBeDefined();
    expect(out.checked.ok).toBe(true);
    expect(out.generated.ok).toBe(true);
    expect(out.generated.code).toContain("export const Counter");
  });
});
