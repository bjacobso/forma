import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { buildPreludeStack, runStackedCodegen } from "./index.mjs";

test("forma.json and package.json form a dual-manifest stacked-preludes package", () => {
  const formaManifest = JSON.parse(
    readFileSync(new URL("./forma.json", import.meta.url), "utf8"),
  );
  const pkgJson = JSON.parse(
    readFileSync(new URL("./package.json", import.meta.url), "utf8"),
  );

  assert.equal(formaManifest.name, "forma-stacked-preludes-example");
  assert.equal(pkgJson.name, "forma-stacked-preludes-example");
  assert.deepEqual(formaManifest.exports, {
    ".": "./src/app.lisp",
    "./email-rules": "./src/email-rules.lisp",
    "./app": "./src/app.lisp",
    "./api": "./src/api.lisp",
  });
  for (const dep of [
    "@forma-language/prelude-elm",
    "@forma-language/prelude-email",
    "@forma-language/prelude-http-api",
    "@forma-language/prelude-rpc",
  ]) {
    assert.ok(formaManifest.dependencies[dep], `forma.json missing ${dep}`);
    assert.ok(pkgJson.dependencies[dep], `package.json missing ${dep}`);
  }
});

test("composePreludePackages builds an RFC 0020 packageTable and bootstrapped stack", () => {
  const stack = buildPreludeStack();

  assert.deepEqual(Object.keys(stack.packageTable), [
    "@forma-language/prelude-elm",
    "@forma-language/prelude-email",
    "@forma-language/prelude-http-api",
    "@forma-language/prelude-rpc",
  ]);

  assert.equal(
    stack.packageTable["@forma-language/prelude-elm"].manifest.prelude,
    "./src/prelude.lisp",
  );
  assert.equal(
    stack.packageTable["@forma-language/prelude-email"].manifest.exports["."],
    "./src/prelude.lisp",
  );
  assert.equal(
    stack.packageTable["@forma-language/prelude-http-api"].manifest.exports["."],
    "./src/prelude.lisp",
  );
  assert.equal(
    stack.packageTable["@forma-language/prelude-rpc"].manifest.exports["."],
    "./src/prelude.lisp",
  );

  // Stacked descriptor registry includes forms from every prelude package.
  assert.ok(stack.prelude.descriptions.get("app"));
  assert.ok(stack.prelude.descriptions.get("rule"));
  assert.ok(stack.prelude.descriptions.get("api"));
  assert.ok(stack.prelude.descriptions.get("rpc-group"));

  // RFC 0020 modulePackageTable and moduleSources are populated.
  assert.equal(stack.modulePackageTable.packages.length, 4);
  assert.ok(
    stack.moduleSources.some(
      (entry) => entry.id === "pkg:@forma-language/prelude-elm/src/prelude.lisp",
    ),
  );
});

test("merged stack.layer injects all prelude services and generates TypeScript", () => {
  const { generated } = runStackedCodegen();

  assert.equal(generated.app.ok, true);
  assert.deepEqual(generated.app.diagnostics, []);
  assert.match(generated.app.code, /export const CampaignDashboard/);
  assert.match(generated.app.code, /export const update/);
  assert.match(generated.app.code, /export const view/);

  assert.equal(generated.email.ok, true);
  assert.deepEqual(generated.email.diagnostics, []);
  assert.match(generated.email.code, /export const OnboardingWelcome/);
  assert.match(generated.email.code, /"onboarding-welcome"/);

  assert.equal(generated.api.ok, true);
  assert.deepEqual(generated.api.diagnostics, []);
  assert.match(generated.api.code, /HttpApiEndpoint\.get/);
  assert.match(generated.api.code, /CampaignApi/);

  assert.ok(generated.rpcForms.includes("rpc-group"));
  assert.ok(generated.rpcForms.includes("rpc"));
});
