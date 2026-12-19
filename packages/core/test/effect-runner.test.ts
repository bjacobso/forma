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

describe("parse-instant", () => {
  it("requires an explicit timezone and rejects invalid readings", async () => {
    const source = `(: times (List Float))
(define times (map (fn [s] (get-or-else (parse-instant s) -1.0))
  ["1970-01-01T01:00:00+01:00" "1970-01-01T00:00:00.001Z"
   "1970-01-01T00:00:00" "1970-13-01T00:00:00Z" "now"]))`;
    expect(await runEffectProgram(source, { entry: "times" })).toMatchObject({
      exit: "success", value: [0, 1, -1, -1, -1],
    });
  });
});

describe("iso-instant", () => {
  it("formats explicit epoch milliseconds in UTC and rejects invalid times", async () => {
    const source = `(: times (List String))
(define times (map (fn [ms] (get-or-else (iso-instant ms) "invalid"))
  [-1.9 0.0 8640000000000000.0 8640000000000001.0]))`;
    expect(await runEffectProgram(source, { entry: "times" })).toMatchObject({
      exit: "success", value: ["1969-12-31T23:59:59.999Z", "1970-01-01T00:00:00.000Z",
        "+275760-09-13T00:00:00.000Z", "invalid"],
    });
    expect(generateEffectProgram('(: bad (Option String)) (define bad (iso-instant "now"))').ok).toBe(false);
  });
});

describe("parse-number", () => {
  it("accepts complete finite numbers and keeps absence distinct from zero", async () => {
    const source = `(: results (List Float))
(define results (map (fn [s] (get-or-else (parse-number s) -99.0))
  ["0" " 2.5 " "1e3" "0x10" "001" "" " " "4px" "NaN" "Infinity" "1e999"]))`;
    const result = await runEffectProgram(source, {entry:"results"});
    expect(result).toMatchObject({exit:"success", value:[0,2.5,1000,16,1,-99,-99,-99,-99,-99,-99]});
    expect(generateEffectProgram(source).code).toContain("Number.isFinite");
    expect(generateEffectProgram("(: bad (Option Float)) (define bad (parse-number 3))").ok).toBe(false);
  });
});

describe("sort-with and compare-text", () => {
  it("keeps ties stable and leaves the original list intact", async () => {
    const source = `
(type Row {:id Int :name String})
(: rows (List Row))
(define rows [{:id 1 :name "ä"} {:id 2 :name "Z"} {:id 3 :name "Z"}])
(: sortedIds (List Int))
(define sortedIds
  (let [sorted (sort-with (fn [a b] (compare-text a.name b.name)) rows)]
    (map (fn [r] r.id) (concat sorted rows))))
`;
    expect(await runEffectProgram(source, { entry: "sortedIds" })).toMatchObject({
      exit: "success", value: [2, 3, 1, 1, 2, 3],
    });
    expect(generateEffectProgram(source).code).toContain(".sort(");
    for (const invalid of ['(compare-text "a" 3)', '(sort-with (fn [a b] (< a b)) [1 2])']) {
      expect(generateEffectProgram(`(define bad ${invalid})`).ok).toBe(false);
    }
  });
});

describe("Effect if-let", () => {
  it.each(["[]", "[n]", "[n (Some 1) m]", "n", "[7 (Some 1)]", "[n 1]", "[n (Some 1) m absent]"])(
    "rejects invalid bindings %s at the author's source",
    bindings => {
      const source = `(: result Int)\n(define result (if-let ${bindings} 1 0))`;
      const result = generateEffectProgram(source, {sourceId:"bind.lisp"});
      expect(result.ok).toBe(false);
      expect(result.diagnostics[0]?.span).toMatchObject({sourceId:"bind.lisp",startLine:2});
    },
  );
});

describe("Effect threading", () => {
  it("locates unsupported threading steps in the author's source", () => {
    for (const step of ["()", "42", "(missing 2)", "(+ false)"]) {
      const source = `(: result Int)\n(define result (->> 4 (- 1) ${step}))`;
      const result = generateEffectProgram(source, {sourceId:"thread.lisp"});
      expect(result.ok).toBe(false);
      const span = result.diagnostics[0]?.span;
      expect(span?.sourceId).toBe("thread.lisp");
      expect(source.slice(span!.startOffset, span!.endOffset)).toBe(step);
    }
  });

  it("threads into an Effect and preserves nested argument order", async () => {
    const program = "(: result (Effect Int)) (define result (-> 5 (->> (- 7)) succeed))";
    expect(await runEffectProgram(program, {entry:"result"})).toMatchObject({exit:"success", value:2});
  });
});

describe("optional record updates", () => {
  it("requires a present record at each intermediate assoc-in segment", () => {
    const setup = "(type Data {:n Int}) (type Row {:data Data :maybe (Optional Data) :table (Map String Data)})\n" +
      "(: put (-> Row Row)) (define put [r] ";
    for (const body of ["(assoc-in r [] 2)", "(assoc-in r :data 2)", "(assoc-in r [:data :n])",
      '(assoc-in r [:table "key" :n] 2)', "(assoc-in r [:maybe :n] 2)", "(assoc-in r [:missing :n] 2)",
      "(assoc-in r [:data :n] false)", "(assoc-in r [:data :missing] 2)"]) {
      const result = generateEffectProgram(setup + body + ")", {sourceId:"nested.lisp"});
      expect(result.ok, body).toBe(false);
      expect(result.diagnostics[0]?.span?.sourceId, body).toBe("nested.lisp");
    }
  });

  it("updates map keys in order and preserves lexical references", async () => {
    const source = `
(: sample (Map String Int))
(define sample
  (let [key "a" table (: {"a" 1} (Map String Int))]
    (assoc table key 2 "b" (get-or-else (get table key) 0) key 3)))`;
    expect(await runEffectProgram(source, {entry:"sample"})).toMatchObject({
      exit:"success", value:{a:3,b:1},
    });
  });
  it("reports dangling keys at the authored location and checks every field", () => {
    const setup = "(type Pair {:x Int :y Int})\n(: change (-> Pair Pair))\n";
    const program = (body: string) => setup + "(define change [r] " + body + ")";
    const partial = program("(assoc r :x 1 :y)");
    const failed = generateEffectProgram(partial, {sourceId:"update.lisp"});
    expect(failed.diagnostics[0]).toMatchObject({
      code:"surface/assoc-pairs", span:{sourceId:"update.lisp", startOffset:partial.lastIndexOf(":y")},
    });
    for (const invalid of ["(assoc r :x false :x 1)", "(assoc r :x 1 :y false)", "(assoc r :x 1 :missing 2)"]) {
      expect(generateEffectProgram(program(invalid)).ok).toBe(false);
    }
  });

  it("removes absent keys, preserves false and keeps nested Options as data", async () => {
    const source = `
(type Row {:id Int :value (Optional Bool)})
(: set-value (-> Row (Option Bool) Row))
(define set-value [row choice] (assoc row :value choice))
(: initial Row)
(define initial {:id 1 :value true})
(: changed (List Row))
(define changed [(set-value initial None) (set-value initial (Some false))
                 (assoc initial :value false) (assoc initial :value None) initial])`;
    expect(await runEffectProgram(source, {entry:"changed"})).toMatchObject({
      exit:"success", value:[{id:1}, {id:1,value:false}, {id:1,value:false}, {id:1}, {id:1,value:true}],
    });
    const result = await runEffectProgram(source, {entry:"changed"});
    if (result.exit === "success") expect(Object.keys((result.value as object[])[0]!)).toEqual(["id"]);
    expect(generateEffectProgram(source.replace(":value false)", ':value "bad")')).ok).toBe(false);
  });
});

describe("bounded pure iteration and decimal formatting", () => {
  it("stops at the guard or the bound and preserves the seed for nonpositive limits", async () => {
    const program = `
(: loop-count (-> Int Int))
(define loop-count [limit] (iterate-while limit 0 (fn [n] (< n 10000)) (fn [n] (+ n 1))))
(: counts (List Int))
(define counts (map (fn [n] (loop-count n)) [-1 0 1 10001]))
(: decimals (List String))
(define decimals (map (fn [n] (get-or-else (fixed-decimal 0.25 n) "invalid")) [-1 0 1 2 101]))`;
    expect(await runEffectProgram(program, { entry: "counts" })).toMatchObject({exit:"success", value:[0,0,1,10000]});
    expect(await runEffectProgram(program, { entry: "decimals" })).toMatchObject({exit:"success", value:["invalid","0","0.3","0.25","invalid"]});
    for (const bad of ['(fn [n] 0) (fn [n] n)', '(fn [n] true) (fn [n] "x")'])
      expect(generateEffectProgram(`(define bad (iterate-while 10 0 ${bad}))`).ok).toBe(false);
  });
});

describe("indexed collection callbacks", () => {
  it("supplies the original position after the value, including duplicates", async () => {
    const program = `
(: selected (List String))
(define selected (filter-indexed (fn [x i] (not (= i 1))) ["a" "a" "b"]))
(: labels (List String))
(define labels (map-indexed (fn [x i] (str x i)) selected))`;
    expect(await runEffectProgram(program, { entry: "labels" })).toMatchObject({
      exit: "success", value: ["a0", "b1"],
    });
    for (const bad of ["map-indexed (fn [x] x)", "filter-indexed (fn [x i] i)", "map-indexed (fn [x i] (trim i))"])
      expect(generateEffectProgram(`(define bad (${bad} ["x"]))`).ok).toBe(false);
  });
});
