import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { Effect } from "effect";
import { readFormaManifest } from "@forma-language/core/node";
import {
  EmailPreludeLayer,
  EmailPreludeService,
  bootstrapEmailPreludes,
  emailPrelude,
  formaManifest,
  generateEmailProgram,
  preludeSource,
} from "../src/index.js";

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const sampleProgram = `
(rule "launch-warmup-3"
  (lanes
    (lane "gmail"   :per-hour 2000)
    (lane "default" :per-hour 16000))
  (when (due? "value-path" 6h) (defer 6h))
  (when (tag? "customer") (skip "already bought"))
  (when (domain? "gmail.com") (send "gmail"))
  (send "default"))
`;

describe("@forma-language/prelude-email", () => {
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
    expect(emailPrelude.sources["email.lisp"]).toBe(preludeSource);
    expect(emailPrelude.bootstrapOrder).toEqual(["email.lisp"]);
  });

  test("bootstraps Email prelude forms", () => {
    const prelude = bootstrapEmailPreludes();
    expect(prelude.descriptions.get("rule")).toBeDefined();
  });

  test("generates valid TypeScript for an email routing rule", () => {
    const result = generateEmailProgram(sampleProgram);
    expect(result.ok).toBe(true);
    expect(result.diagnostics).toEqual([]);
    expect(result.code).toContain('export const LaunchWarmup3 = { "name": "launch-warmup-3"');
  });

  test("injects and runs EmailPreludeService via EmailPreludeLayer", () => {
    const program = Effect.gen(function* () {
      const svc = yield* EmailPreludeService;
      const prelude = svc.bootstrap();
      const checked = svc.check(sampleProgram);
      const generated = svc.generate(sampleProgram);
      return { prelude, checked, generated };
    });
    const out = Effect.runSync(program.pipe(Effect.provide(EmailPreludeLayer)));
    expect(out.prelude.descriptions.get("rule")).toBeDefined();
    expect(out.checked.ok).toBe(true);
    expect(out.generated.ok).toBe(true);
    expect(out.generated.code).toContain("LaunchWarmup3");
  });
});
