import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  elaborateEffectProgram,
  generateEffectProgram,
  runEffectProgram,
  runElaboratedEffectProgram,
} from "../src/Mechanics.js";
import { inferSourceStr } from "../src/Type.js";

const repoRoot = resolve(import.meta.dirname, "../../..");
const crudUsersSource = readFileSync(
  resolve(repoRoot, "conformance/effect-typescript/cases/crud-users/program.lisp"),
  "utf8",
);
const crudUsersExpected = readFileSync(
  resolve(repoRoot, "conformance/effect-typescript/cases/crud-users/expected.ts"),
  "utf8",
);

describe("crud-users Role union regression", () => {
  it("uses keyword :admin matching (type Role (Union :admin :member)) and generates expected.ts", () => {
    expect(crudUsersSource).toContain("(= (get user :role) :admin)");
    expect(crudUsersSource).not.toContain('(= (get user :role) "admin")');

    const generated = generateEffectProgram(crudUsersSource, { sourceId: "program.lisp" });
    expect(generated.ok).toBe(true);
    expect(generated.diagnostics).toEqual([]);
    expect(generated.code).toBe(crudUsersExpected);
  });

  it("checks cleanly under the pure Forma HM checker when comparing Role with :admin", async () => {
    const pureSource = `
      (type Role (Union :admin :member))
      (type User {:id String :name String :email String :role Role :nickname (Optional String)})
      (define is-admin [user] (= (get user :role) :admin))
      (is-admin {:id "u-1" :name "Ada" :email "ada@example.com" :role :admin :nickname None})
    `;
    const inferred = await Effect.runPromise(inferSourceStr(pureSource));
    expect(inferred).toBe("Bool");
  });
});

describe("in-process Effect runner (runEffectProgram)", () => {
  it("runs crud-users end-to-end with in-memory layers (UserRepoMemory + IdsMock)", async () => {
    const program = `${crudUsersSource}
(layer IdsMock
  :provides Ids
  :setup [counter (ref-make 0)]
  (define next []
    (do! [_ (ref-update counter (fn [n] (+ n 1)))
          n (ref-get counter)]
      (succeed (UserId (str "user-" n))))))

(: AppMock (Layer [UserRepo Ids] [] []))
(layer AppMock (layer-merge UserRepoMemory IdsMock))

(: __repl (Effect {:ada User :renamed String :admins (List String) :fallback String :after-delete (List String)} [InvalidUser DuplicateEmail UserNotFound] []))
(define __repl
  (provide
    (do! [ada (create-user {:name "Ada" :email "ada@example.com" :role :admin})
          _ (create-user {:name "Grace" :email "grace@example.com" :role :admin})
          _ (create-user {:name "Linus" :email "linus@example.com" :role :member})
          renamed (rename-user (get ada :id) "Ada Lovelace")
          admins admin-names
          _ (delete-user (UserId "user-2"))
          after-delete admin-names
          fallback (find-or-default (UserId "user-99") "nobody")]
      (succeed {:ada ada :renamed (get renamed :name) :admins admins :fallback fallback :after-delete after-delete}))
    AppMock))
`;
    const result = await runEffectProgram(program);
    expect(result).toEqual({
      exit: "success",
      value: {
        ada: { id: "user-1", name: "Ada", email: "ada@example.com", role: "admin" },
        renamed: "Ada Lovelace",
        admins: ["Ada Lovelace <ada@example.com>", "Grace <grace@example.com>"],
        fallback: "nobody",
        "after-delete": ["Ada Lovelace <ada@example.com>"],
      },
      logs: [],
    });
  });

  it("reports typed Effect failures matching EffectRunner Exit JSON shape", async () => {
    const program = `${crudUsersSource}
(layer IdsMock
  :provides Ids
  (define next [] (succeed (UserId "user-1"))))

(: __repl (Effect User [InvalidUser DuplicateEmail] []))
(define __repl
  (provide
    (create-user {:name "  " :email "ada@example.com" :role :admin})
    (layer-merge UserRepoMemory IdsMock)))
`;
    const result = await runEffectProgram(program);
    expect(result.exit).toBe("failure");
    if (result.exit === "failure") {
      expect(result.errors).toEqual([{ _tag: "InvalidUser", reason: "name is required" }]);
      expect(result.defects).toEqual([]);
      expect(result.interrupted).toBe(false);
      expect(result.logs).toEqual([]);
    }
  });

  it("returns a clean structured error when a required service has no layer", async () => {
    const program = `
(service Clock (: now (Effect Int)))
(: __repl (Effect Int [] [Clock]))
(define __repl Clock.now)
`;
    const result = await runEffectProgram(program);
    expect(result.exit).toBe("crash");
    if (result.exit === "crash") {
      expect(result.defects[0]).toContain("Unprovided service requirement(s): Clock");
      expect(result.logs).toEqual([]);
    }
  });

  it("captures (log ...) output without touching global console and supports layer-provide", async () => {
    const program = `
(service Store (: get (-> String (Effect String))))
(service Greeter (: greet (-> String (Effect String))))

(layer StoreMock
  :provides Store
  (define get [k] (succeed (str "Hello, " k "!"))))

(layer GreeterLive
  :provides Greeter
  (define greet [name]
    (do! [msg (Store.get name)
          _ (log "greeted" name)]
      (succeed msg))))

(: AppLive (Layer [Greeter] [] []))
(layer AppLive (layer-provide GreeterLive StoreMock))

(: __repl (Effect String [] []))
(define __repl (provide (Greeter.greet "Forma") AppLive))
`;
    const result = await runEffectProgram(program);
    expect(result).toEqual({
      exit: "success",
      value: "Hello, Forma!",
      logs: ["greeted Forma"],
    });
  });

  it("supports catch tags, catch-all, map-error, or-else-succeed, option, and result", async () => {
    const program = `
(error NotFound {:key String})
(error Forbidden {:user String})
(service Storage (: read (-> String (Effect String [NotFound Forbidden] []))))

(layer StorageMock
  :provides Storage
  (define read [k]
    (cond
      (= k "missing") (fail (NotFound {:key k}))
      (= k "secret") (fail (Forbidden {:user "guest"}))
      :else (succeed (str "val:" k)))))

(: read-or-explain (-> String (Effect String [] [Storage])))
(define read-or-explain [k]
  (catch (Storage.read k)
    (NotFound e) (succeed (str "missing:" (get e :key)))
    (Forbidden e) (succeed (str "denied:" (get e :user)))))

(: __repl (Effect {:a String :b String :c String :d String} [] []))
(define __repl
  (provide
    (do! [a (read-or-explain "ok")
          b (read-or-explain "missing")
          c (read-or-explain "secret")
          d (or-else-succeed (Storage.read "missing") "fallback")]
      (succeed {:a a :b b :c c :d d}))
    StorageMock))
`;
    const result = await runEffectProgram(program);
    expect(result).toEqual({
      exit: "success",
      value: { a: "val:ok", b: "missing:missing", c: "denied:guest", d: "fallback" },
      logs: [],
    });
  });

  it("supports concurrency (all, for-each, fork, join) and streams", async () => {
    const program = `
(: __repl (Effect {:pair (Tuple Int Int) :sum Int} [] []))
(define __repl
  (do! [pair (all [(succeed 10) (succeed 32)] :concurrency 2)
        worker (fork (stream-run-fold (stream-filter (stream-range 1 6) (fn [n] (= (mod n 2) 0))) 0 (fn [acc n] (+ acc n))))
        total (join worker)]
    (succeed {:pair pair :sum total})))
`;
    const result = await runEffectProgram(program);
    expect(result).toEqual({
      exit: "success",
      value: { pair: [10, 32], sum: 12 },
      logs: [],
    });
  });

  it("supports runElaboratedEffectProgram directly and enforces stepLimit", async () => {
    const program = `
(: __repl (Effect Int [] []))
(define __repl (succeed (+ 1 2 3)))
`;
    const elaboration = elaborateEffectProgram(program, { sourceId: "inline.lisp" });
    expect(elaboration.ok).toBe(true);

    const ok = await runElaboratedEffectProgram(elaboration);
    expect(ok).toEqual({ exit: "success", value: 6, logs: [] });

    const limited = await runElaboratedEffectProgram(elaboration, { stepLimit: 1 });
    expect(limited.exit).toBe("timeout");
  });

  it("validates schemas in decode including recursive schemas, refinements, and catchTag SchemaError", async () => {
    const recursiveSource = readFileSync(
      resolve(repoRoot, "conformance/effect-typescript/cases/recursive-schemas/program.lisp"),
      "utf8",
    );
    const harness = `${recursiveSource}
(service Input (: raw (Effect Json)))
(: __repl (Effect String [InvalidProperty] [Input.raw]))
(define __repl
  (do! [raw Input.raw
        prop (parse-property raw)]
    (succeed (get prop :label))))`;

    const validRun = await runEffectProgram(harness, {
      services: {
        Input: {
          raw: () => ({
            name: "ok-slug",
            label: "Valid",
            tags: ["a", "b"],
            "visible-when": { kind: "not", rule: { kind: "present", attribute: "other-slug" } },
          }),
        },
      },
    });
    expect(validRun).toEqual({ exit: "success", value: "Valid", logs: [] });

    const invalidRun = await runEffectProgram(harness, {
      services: {
        Input: {
          raw: () => ({
            name: "ok-slug",
            label: "Valid",
            tags: ["a", "b"],
            "visible-when": { kind: "not", rule: { kind: "present", attribute: "INVALID!" } },
          }),
        },
      },
    });
    expect(invalidRun).toEqual({
      exit: "failure",
      errors: [{ _tag: "InvalidProperty", message: "property does not match the schema" }],
      defects: [],
      interrupted: false,
      logs: [],
    });
  });

  it("is 100% browser/Worker-safe (zero node:*, zero eval, zero new Function)", () => {
    const runnerSource = readFileSync(
      resolve(repoRoot, "packages/core/src/mechanics/effect-runner.ts"),
      "utf8",
    );
    const codeOnly = runnerSource
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    expect(codeOnly).not.toMatch(/from\s+["']node:/);
    expect(codeOnly).not.toMatch(/\beval\s*\(/);
    expect(codeOnly).not.toMatch(/\bnew\s+Function\b/);
  });
});
