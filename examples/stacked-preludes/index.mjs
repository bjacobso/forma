import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { Effect } from "effect";

async function loadPackage(specifier, workspaceFallback) {
  try {
    return await import(specifier);
  } catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
    return await import(new URL(workspaceFallback, import.meta.url));
  }
}

const { composePreludePackages } = await loadPackage(
  "@forma-language/forma/preludes",
  "../../packages/forma/dist/preludes.mjs",
);
const { ElmPreludeService, elmPrelude } = await loadPackage(
  "@forma-language/prelude-elm",
  "../../packages/prelude-elm/dist/index.mjs",
);
const { EmailPreludeService, emailPrelude } = await loadPackage(
  "@forma-language/prelude-email",
  "../../packages/prelude-email/dist/index.mjs",
);
const { HttpApiPreludeService, httpApiPrelude } = await loadPackage(
  "@forma-language/prelude-http-api",
  "../../packages/prelude-http-api/dist/index.mjs",
);
const { RpcPreludeService, rpcPrelude } = await loadPackage(
  "@forma-language/prelude-rpc",
  "../../packages/prelude-rpc/dist/index.mjs",
);

const readSource = (relativePath) =>
  readFileSync(new URL(relativePath, import.meta.url), "utf8");

export const stackedSources = {
  app: readSource("./src/app.lisp"),
  emailRules: readSource("./src/email-rules.lisp"),
  api: readSource("./src/api.lisp"),
};

/**
 * Stack four isolated prelude packages (`elm`, `email`, `http-api`, `rpc`)
 * into a single bootstrapped prelude, merged Effect Layer, and RFC 0020
 * package table.
 */
export function buildPreludeStack() {
  return composePreludePackages([
    elmPrelude,
    emailPrelude,
    httpApiPrelude,
    rpcPrelude,
  ]);
}

/**
 * Provide the composed `stack.layer` to a single Effect program that invokes
 * multiple prelude services (`ElmPreludeService`, `EmailPreludeService`,
 * `HttpApiPreludeService`, and `RpcPreludeService`).
 */
export function runStackedCodegen(sources = stackedSources) {
  const stack = buildPreludeStack();

  const program = Effect.gen(function* () {
    const elm = yield* ElmPreludeService;
    const email = yield* EmailPreludeService;
    const httpApi = yield* HttpApiPreludeService;
    const rpc = yield* RpcPreludeService;

    const appResult = elm.generate(sources.app, { sourceId: "src/app.lisp" });
    const emailResult = email.generate(sources.emailRules, {
      sourceId: "src/email-rules.lisp",
    });
    const apiResult = httpApi.generate(sources.api, {
      sourceId: "src/api.lisp",
    });
    const rpcPreludeBoot = rpc.bootstrap();

    return {
      app: appResult,
      email: emailResult,
      api: apiResult,
      rpcForms: ["rpc-group", "rpc"].filter(
        (name) => rpcPreludeBoot.descriptions.get(name) !== undefined,
      ),
    };
  });

  const generated = Effect.runSync(program.pipe(Effect.provide(stack.layer)));

  return {
    stack,
    packageNames: Object.keys(stack.packageTable),
    packageTable: stack.packageTable,
    generated,
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const { packageNames, packageTable, generated } = runStackedCodegen();

  console.log("Stacked RFC 0020 prelude packages:");
  for (const name of packageNames) {
    const { manifest } = packageTable[name];
    console.log(
      `  - ${manifest.name}@${manifest.version} (prelude: ${manifest.prelude})`,
    );
  }

  for (const [label, result] of [
    ["Elm (src/app.lisp)", generated.app],
    ["Email (src/email-rules.lisp)", generated.email],
    ["HttpApi (src/api.lisp)", generated.api],
  ]) {
    if (!result.ok) {
      throw new Error(
        `${label} failed:\n${JSON.stringify(result.diagnostics, null, 2)}`,
      );
    }
    console.log(`\n=== ${label} ===\n${result.code.trim()}`);
  }
}
