import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { checkBloodModule, elaborateEffectProgram } from "@forma-language/core/mechanics";
import { JsonAbi } from "../src/json-abi.js";
import { createTargetSession } from "../src/cli/targets.js";

const root = resolve(import.meta.dirname, "../../../conformance/effect-typescript/cases");

// Effect conformance programs the Blood target generates. Moving a program
// into this list means it also compiles and, where probes exist below, agrees.
const supported = [
  "builtin-contracts", "crud-users", "defect-checkout", "multi-service-checkout", "named-callbacks",
  "ontology-actions", "operational-effects", "pure-domain-logic", "typed-errors", "verified-ledger",
];

function generate(name: string) {
  const path = join(root, name, "program.lisp");
  if (!existsSync(path)) return undefined;
  const { program } = elaborateEffectProgram(readFileSync(path, "utf8"), { sourceId: name });
  return program?.ok ? checkBloodModule(program) : undefined;
}

const provide = (expression: string, ...layers: string[]) => layers.reduce((inner, layer) => `(provide ${inner} ${layer})`, expression);

// Each probe must produce the same observation on every execution path.
const probes: Record<string, { readonly setup: string; readonly run: readonly string[] }> = {
  "pure-domain-logic": {
    setup: `(: ada Customer) (define ada (Customer {:id "c1" :name "Ada" :tier "pro" :email "ada@example.com"}))
      (: linus Customer) (define linus (Customer {:id "c2" :name "Linus" :tier "free"}))
      (: items (List LineItem))
      (define items [(LineItem {:sku "apple" :quantity 3 :unit-cents 120}) (LineItem {:sku "ghost" :quantity 0 :unit-cents 999})
        (LineItem {:sku "fig" :quantity 1 :unit-cents 300})])`,
    run: ["(subtotal items)", "(discount-for ada)", "(discount-for linus)", '(apply-discount {:type "Percent" :rate 10} 655)',
      "(contact ada)", "(contact linus)", "(skus items)", "(summarize ada items)", "(summarize linus [])", "(outcome-label linus [])",
      "(upgrade linus)", "(loud-names [ada linus])", "tier-discounts", "ada"],
  },
  "named-callbacks": {
    setup: `(layer Prices :provides Catalog
      (define price [sku] (succeed (if (= sku "a") (Some 3) (if (= sku "b") (Some 4) None)))))`,
    run: [provide('(price-all ["a" "b"])', "Prices"), provide('(price-all-concurrently ["b" "a"])', "Prices"),
      provide('(price-all ["a" "zz"])', "Prices"), '(shout-all ["x" "y"])', "(shout-all [])"],
  },
  "typed-errors": {
    setup: `(layer Disk :provides Storage (define read [user key]
      (cond (= key "missing") (fail (NotFound {:key key})) (= user "eve") (fail (Forbidden {:user user}))
        (= key "busy") (fail (RateLimited {:retry-after 7})) :else (succeed (str user ":" key)))))`,
    run: [
      ...["read-or-explain", "read-anything", "read-wrapped", "read-with-default", "read-option", "describe-read"].flatMap(f =>
        [["ada", "doc"], ["ada", "missing"], ["eve", "doc"], ["ada", "busy"]].map(([user, key]) => provide(`(${f} "${user}" "${key}")`, "Disk"))),
      // A defect has no portable observation, so only the success is compared.
      provide('(read-or-die "ada" "doc")', "Disk"),
    ],
  },
  "crud-users": {
    setup: `(layer OneId :provides Ids (define next [] (succeed (UserId "u1"))))
      (: scenario (Effect (List String) [UserNotFound DuplicateEmail InvalidUser] [UserRepo Ids]))
      (define scenario (do! [made (create-user {:name "Ada" :email "ada@x.io" :role "admin"})
        renamed (rename-user (get made :id) "Ada L")
        names admin-names
        found (find-or-default (UserId "nope") "none")
        _ (delete-user (get made :id))
        after admin-names]
        (succeed (concat (concat names [found (get renamed :name) (display-name renamed)]) after))))
      (: dup (Effect User [UserNotFound DuplicateEmail InvalidUser] [UserRepo Ids]))
      (define dup (do! [_ (create-user {:name "Ada" :email "ada@x.io" :role "member"})]
        (create-user {:name "Bob" :email "ada@x.io" :role "member"})))`,
    run: ["scenario", "dup", '(create-user {:name " " :email "a@b" :role "member"})', '(create-user {:name "Cy" :email "nope" :role "member"})',
      '(delete-user (UserId "ghost"))', '(create-user {:name "Di" :email "d@i" :role "member"})'].map(e => provide(e, "UserRepoMemory", "OneId")),
  },
  "multi-service-checkout": {
    setup: `(layer FixedClock :provides Clock (define now [] (succeed 1700)))
      (layer Stocked :provides Inventory
        (define reserve [sku n] (if (> n 5) (fail (OutOfStock {:sku sku})) (succeed nil)))
        (define release [sku n] (succeed nil)))
      (layer Card :provides Payments (define charge [customer cents]
        (if (= customer "broke") (fail (PaymentDeclined {:reason "no funds"})) (succeed (str "ch-" cents)))))
      (: order (-> String Int OrderRequest))
      (define order [who n] {:customer who :lines [{:sku (Sku "apple") :quantity n}]})`,
    run: ['(order "ada" 2)', '(order "ada" 9)', '(order "broke" 1)', '{:customer "ada" :lines []}'].map(order =>
      provide(`(place-order ${order})`, "FixedClock", "Stocked", "Card")),
  },
};

describe("Blood parity with Effect conformance programs", () => {
  it("generates the supported programs and locates every gap in the rest", () => {
    const generated: string[] = [];
    for (const name of readdirSync(root)) {
      const result = generate(name);
      if (!result) continue;
      if (result.code !== undefined) generated.push(name);
      else for (const d of result.diagnostics) {
        expect(d.code).toBe("target/unsupported");
        expect(d.span?.sourceId).toBe(name);
      }
    }
    expect(generated).toEqual(supported);
  });

  it.skipIf(!process.env.FORMA_BLOOD)("compiles every generated program", ({ onTestFinished }) => {
    const directory = mkdtempSync(join(tmpdir(), "forma-parity-"));
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    writeFileSync(join(directory, "package.blood"), 'Package { name: "session" }\n');
    for (const name of supported) {
      writeFileSync(join(directory, "main.blood"), `namespace session\n\n${generate(name)!.code}`);
      const result = spawnSync(process.env.FORMA_BLOOD!, ["check"], { cwd: directory, encoding: "utf8", timeout: 60_000 });
      expect(result.status, `${name}\n${result.stdout}${result.stderr}`).toBe(0);
    }
  }, 300_000);

  it.skipIf(!process.env.FORMA_BLOOD)("agrees on numbers, collections and tagged data", async ({ onTestFinished }) => {
    const { submit, close } = createTargetSession(new JsonAbi(), "blood");
    onTestFinished(close);
    expect(await submit(`:effect
      (type Shape (Tagged :tag kind (Circle {:r Float}) (Dot {})))
      (type P {:name String :nick (Optional String) :pos (Tuple Int Float) :tags (List String)})
      (: area (-> Shape Float))
      (define area [s] (match s (Circle c) (* 3.0 (* (get c :r) (get c :r))) Dot 0.0))
      (: nums (List Int)) (define nums [7 -7 3])
      (: stats (-> (List Int) (Map String Int)))
      (define stats [xs] {"sum" (sum xs) "n" (count xs) "max" (reduce (fn [a b] (max a b)) 0 xs)})
      (: p P) (define p {:name "a$b" :pos [1 2.5] :tags ["x" "y"]})
      (: halves (-> (List Int) (List Float))) (define halves [xs] (map (fn [x] (/ x 2)) xs))`)).toMatch(/^Kept/u);
    const expressions = ["(mod 7 3)", "(mod -7 3)", "(mod 7 -3)", "(quot -7 2)", "(round 2.5)", "(round -2.5)", "(floor -1.5)", "(ceil 1.2)",
      '(area {:kind "Circle" :r 1.5})', '(area {:kind "Dot"})', "(stats nums)", "p", "(get p :nick)", "(halves nums)", "(sqrt 2.0)",
      "(- 5)", "(abs -3)", "(abs -2.5)", "(/ 6 3)", "(+ 1 0.0)", "(* 2 (if true 1.0 3.0))", "(sum [1.5 2.0])", "(max 1 2.5)", "(= 1.0 1)",
      '(get (stats nums) "zz")', "(reverse nums)", '(split "a,b,,c" ",")', '(keys (dissoc (stats nums) "n"))', "(includes? nums 3)",
      '(str "n=" 5 " " true)', "(Some [1 2])", "[(Some 1) None]"];
    for (const expression of expressions) {
      expect(await submit(`:compare-targets ${expression}`), expression).toContain("forma = effect-ts = blood native = blood VM");
    }
  }, 600_000);

  for (const [name, probe] of Object.entries(probes)) {
    it.skipIf(!process.env.FORMA_BLOOD)(`agrees with the interpreter and Effect TypeScript on ${name}`, async ({ onTestFinished }) => {
      const { submit, close } = createTargetSession(new JsonAbi(), "blood");
      onTestFinished(close);
      expect(await submit(`:load-file ${join(root, name, "program.lisp")}`)).toMatch(/^Kept/u);
      expect(await submit(`:effect ${probe.setup}`)).toMatch(/^Kept/u);
      // A mismatch on any path throws with both observations.
      for (const expression of probe.run) {
        expect(await submit(`:compare-targets ${expression}`), expression).toContain("forma = effect-ts = blood native");
      }
    }, 600_000);
  }
});
