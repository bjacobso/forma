import { Effect } from "effect";
import { PRELUDE_SOURCE } from "@forma-language/core/expander";
import {
  generateEffectProgram,
  generateMechanicsEffectSchemaModule,
  mechanicsPackageableDeclarations,
} from "@forma-language/core/mechanics";
import { parseManyToSExpr } from "@forma-language/core/reader";
import { canonicalIrMediaType, schemaDeclarationsJson } from "./canonicalIr";
import {
  contractSource,
  defineEntityDescriptor,
  entitySchemaSource,
  gadtExistentialListSource,
  gadtInvalidTransitionSource,
  gadtStateMachineSource,
  metakitAccountSource,
  metakitBrokenGuardSource,
  undeclaredCapabilitySource,
  undeclaredFailureSource,
} from "./sources";
import type { PipelineDef } from "./types";

const helloSource = `(let [rate 150
      hours 40
      revenue (* rate hours)
      cost 4000
      margin (- revenue cost)
      margin-pct (/ margin revenue)]
  {:revenue revenue
   :cost cost
   :margin margin
   :margin-pct (round (* margin-pct 100))})`;

const pipesSource = `(define orders [12 30 18 7])

(->> orders
  (map (fn [total] (* total 100)))
  (reduce + 0))`;

const typesSource = `(fn [x] (+ x 1))`;

const typesRecordSource = `(fn [order]
  (+ (get order :subtotal) (get order :tax)))`;

const typesBrokenSource = `(fn [x] (+ x "oops"))`;

const gradesSource = `(define grade  [score]
  (cond
    (>= score 90) "A"
    (>= score 80) "B"
    (>= score 70) "C"
    (>= score 60) "D"
    :else "F"))

(map grade [95 82 75 63 45])`;

const effectTsSource = `(type CartId (Brand String))
(type CustomerId (Brand String))

(type CheckoutLine {:sku String
 :quantity Int
 :price-cents Int})

(type CheckoutRequest {:cart-id CartId
 :customer-id CustomerId
 :coupon (Option String)
 :lines (List CheckoutLine)})

(type Cart {:cart-id CartId
 :lines (List CheckoutLine)})

(type PricedCart {:cart Cart
 :total-cents Int})

(type CheckoutResult {:order-id String
 :total-cents Int})

(error CheckoutRejected {:reason String})

(service CartRepo
  (: load (-> CheckoutRequest (Effect Cart [CheckoutRejected] []))))

(service Pricing
  (: price (-> Cart CheckoutRequest (Effect PricedCart [CheckoutRejected] []))))

(service Orders
  (: create (-> PricedCart (Effect CheckoutResult [CheckoutRejected] []))))

(: checkout (-> CheckoutRequest (Effect CheckoutResult [CheckoutRejected] [CartRepo.load Pricing.price Orders.create])))
(define checkout [request]
  (do!
    [cart (<- (CartRepo.load request))
     priced (<- (Pricing.price cart request))
     order (<- (Orders.create priced))]
    (succeed order)))`;

const schemaSource = `(type CartId (Brand String))
(type CustomerId (Brand String))

(type CheckoutLine {:sku String
 :quantity Int
 :price-cents Int})

(type CheckoutRequest {:cart-id CartId
 :customer-id CustomerId
 :coupon (Option String)
 :lines (List CheckoutLine)})`;

const threadLastMacro = preludeSection(";; ->>") ?? `(macro (->> x forms ...)
  ...)`;

export const pipelines: readonly PipelineDef[] = [
  {
    id: "entities",
    group: "domain",
    title: "Keywords Are Library Code",
    tagline: "Entity and query keywords come from a prelude, not the compiler, and elaborate into typed IR.",
    badge: "preview",
    source: entitySchemaSource,
    passes: ["parse", "expand"],
    preludes: "ontology",
    context: {
      label: "Descriptor from preludes/ontology.lisp",
      code: defineEntityDescriptor,
    },
    preview: {
      targetLabel: `Canonical IR declarations (${canonicalIrMediaType})`,
      language: "json",
      output: schemaDeclarationsJson(),
      notice:
        "Pinned canonical-ir output for this exact source (conformance/fixtures/canonical-ir, checked against the TypeScript engine in CI). The browser engine does not run ontology elaboration yet, so edits do not change this pane.",
    },
    narration: [
      {
        stage: "source",
        md: "`entity` is not a compiler keyword. The form definition below the editor comes from `preludes/ontology.lisp` and declares the syntax, hole types, and IR projection.",
      },
      {
        stage: "parse",
        md: "Reading is domain-neutral. The reader sees ordinary lists, vectors, and maps, and every node keeps its source span.",
      },
      {
        stage: "expand",
        md: "These forms are descriptors, not macros, so expansion leaves them intact for the elaborator.",
      },
      {
        stage: "target",
        md: "Elaboration resolves `Employee`, checks that `:where` is boolean, projects the selected fields, and emits typed declarations. This is the stored canonical IR artifact for this source.",
      },
    ],
  },
  {
    id: "contracts",
    group: "domain",
    title: "The Type Says What Code Can Do",
    tagline: "Inference names an operation's result, its failures, and every capability it touches. Leave one out and it won't compile.",
    badge: "live",
    source: contractSource,
    passes: ["parse", "expand", "typecheck"],
    variants: [
      {
        id: "declared",
        label: "Declared",
        source: contractSource,
        stage: "typecheck",
        description: "The signature lists the failure and the capability the body uses.",
      },
      {
        id: "missing-capability",
        label: "Missing capability",
        source: undeclaredCapabilitySource,
        stage: "typecheck",
        description: "The body calls Console.print, but the signature requires nothing.",
      },
      {
        id: "missing-failure",
        label: "Missing failure",
        source: undeclaredFailureSource,
        stage: "typecheck",
        description: "Console.print can fail with ConsoleUnavailable, but the signature says it cannot fail.",
      },
    ],
    narration: [
      {
        stage: "source",
        md: "`service` declares a capability and how it can fail. `log` calls `Console.print`, and its signature says so.",
      },
      {
        stage: "typecheck",
        md: "Inference produces `Effect<Unit, ErrorSet<ConsoleUnavailable>, RequirementSet<Console.print>>`: the success value, the closed set of failures, and the closed set of required capabilities.",
      },
      {
        stage: "typecheck",
        md: "Switch to a variant that drops `Console.print` or `ConsoleUnavailable` from the signature. The typechecker rejects the operation and the diagnostic points at the `define` form.",
      },
    ],
  },
  {
    id: "effect-ts",
    group: "domain",
    title: "Contracts Generate Effect TypeScript",
    tagline: "Services and operations become Effect TypeScript, and each required capability becomes a Context service.",
    badge: "preview",
    source: effectTsSource,
    passes: ["parse"],
    preview: {
      targetLabel: "Generated Effect TypeScript",
      language: "typescript",
      output: effectTypeScriptTarget(effectTsSource),
      notice: "This target is generated in-browser from mechanics service and operation declarations through @forma-language/forma/mechanics.",
    },
    narration: [
      {
        stage: "parse",
        md: "`service` and `define` describe a typed effect boundary. The live pass reads those forms into mechanics artifacts.",
      },
      {
        stage: "target",
        md: "The target pane lowers service requirements into Effect Context tags and turns `<-` bindings into `yield*` inside `Effect.gen`.",
      },
    ],
  },
  {
    id: "effect-schema",
    group: "domain",
    title: "Schemas Generate Validators",
    tagline: "Forma schema declarations compile into Effect Schema validators.",
    badge: "preview",
    source: schemaSource,
    passes: ["parse"],
    preview: {
      targetLabel: "Generated Effect Schema",
      language: "typescript",
      output: effectSchemaTarget(schemaSource),
      notice: "This target is generated in-browser from the parsed Forma schema declarations through @forma-language/forma/mechanics.",
    },
    narration: [
      {
        stage: "source",
        md: "`type` is already a Forma mechanics artifact form. The live pass reads the Lisp source into structured forms.",
      },
      {
        stage: "target",
        md: "The target pane is generated from those parsed schema declarations through `@forma-language/forma/mechanics`, then emitted as Effect Schema code.",
      },
    ],
  },
  {
    id: "metakit",
    group: "domain",
    title: "MetaKit Rules & Transitions",
    tagline: "Declare state invariants and guarded transitions once; get 3-valued partial evaluation, bounded counterexamples, and `@doeixd/metakit` Effect 4 TypeScript.",
    badge: "live",
    source: metakitAccountSource,
    passes: ["parse", "typecheck"],
    preludes: "metakit",
    dialect: "metakit",
    target: {
      targetLabel: "Generated @doeixd/metakit TypeScript",
      language: "typescript",
      notice: "Compiled live in your browser Web Worker with 3-valued partial evaluation and bounded invariant checking.",
    },
    variants: [
      {
        id: "safe-guard",
        label: "Safe guard",
        source: metakitAccountSource,
        stage: "target",
        description: "Withdraw checks (- state.balance state.reserved), so the Account invariant holds across Ledger.",
      },
      {
        id: "broken-guard",
        label: "Broken guard (missing - reserved)",
        source: metakitBrokenGuardSource,
        stage: "target",
        description: "Weakening Withdraw to (<= input.amount state.balance) surfaces a concrete invariant counterexample.",
      },
    ],
    narration: [
      {
        stage: "source",
        md: "`invariant`, `transition`, and `machine` come from `@forma-language/prelude-metakit`. `Account` keeps `reserved <= balance`, and `Withdraw` guards against spending reserved funds.",
      },
      {
        stage: "typecheck",
        md: "The browser Web Worker validates field references, runs 3-valued partial evaluation on `Withdraw`, and checks `Ledger` over a bounded state domain.",
      },
      {
        stage: "target",
        md: "The target pane shows live partial evaluation (`frozen` short-circuits to `False`; `open` without `amount` simplifies to an `Unknown` residual), the bounded invariant verdict, and the emitted `@doeixd/metakit` Effect 4 TypeScript.",
      },
      {
        stage: "target",
        md: "Switch to **Broken guard (missing `- reserved`)** — or delete `state.reserved` from `Withdraw` — to watch the bounded checker immediately refute `Ledger` with a concrete counterexample.",
      },
    ],
  },
  {
    id: "full-pipeline",
    group: "core",
    title: "The Complete Pipeline",
    tagline: "One program through every pass: a `cond` macro expands, a function infers, and the value projects to JSON.",
    badge: "live",
    source: gradesSource,
    passes: ["parse", "expand", "typecheck", "evaluate"],
    target: {
      targetLabel: "Portable JSON result",
      language: "json",
      notice: "Generated live from the evaluated value. Edit the source to update this projection.",
    },
    narration: [
      { stage: "source", md: "Edit the grade function or its sample scores. Every stage below runs again from this source." },
      { stage: "parse", md: "Read turns the text into an S-expression tree with source locations." },
      { stage: "expand", md: "The prelude's `cond` macro expands to the smaller core language." },
      { stage: "typecheck", md: "Typecheck infers types for the grade function and its expressions." },
      { stage: "evaluate", md: "Eval runs the checked program and produces a list of grades." },
      { stage: "target", md: "The evaluated list is projected into portable JSON. This result updates when the source changes." },
    ],
  },
  {
    id: "types",
    group: "core",
    title: "Types Without Writing Types",
    tagline: "Infer the shape of a function from how its body uses values.",
    badge: "live",
    source: typesSource,
    passes: ["parse", "expand", "typecheck"],
    variants: [
      {
        id: "inferred",
        label: "Scalar",
        source: typesSource,
        stage: "typecheck",
        description: "Scalar function inference path.",
      },
      {
        id: "record-row",
        label: "Record",
        source: typesRecordSource,
        stage: "typecheck",
        description: "Infer an open record shape from field reads.",
      },
      {
        id: "type-error",
        label: "Type error",
        source: typesBrokenSource,
        stage: "typecheck",
        description: "Real typecheck diagnostic path.",
      },
    ],
    narration: [
      {
        stage: "source",
        md: "There are no type annotations here. The body adds one, so the argument and result are constrained by use.",
      },
      {
        stage: "typecheck",
        md: "The typecheck pass produces the headline inferred type and a table of every expression type the engine exposes. The record variant infers a row shape from `get` calls.",
      },
      {
        stage: "typecheck",
        md: "Switch to the type-error variant, or edit `1` into a string, to make the diagnostic land on the typecheck stage instead of turning into a runtime surprise.",
      },
    ],
  },
  {
    id: "gadt-state-machine",
    group: "core",
    title: "State Machines Checked by Types",
    tagline: "Indexed constructors and existentials make invalid state transitions fail at compile time.",
    badge: "live",
    source: gadtStateMachineSource,
    passes: ["parse", "expand", "typecheck", "evaluate"],
    variants: [
      {
        id: "valid-pipeline",
        label: "Valid pipeline",
        source: gadtStateMachineSource,
        stage: "evaluate",
        description: "DraftOrder -> AddItem -> Pay -> Ship compiles and evaluates to ShippedOrder.",
      },
      {
        id: "invalid-transition",
        label: "Invalid transition",
        source: gadtInvalidTransitionSource,
        stage: "typecheck",
        description: "Shipping a DraftOrder fails at compile time (Order Draft vs Order Paid).",
      },
      {
        id: "existential-list",
        label: "Existential list",
        source: gadtExistentialListSource,
        stage: "evaluate",
        description: "SomeOrder wraps mixed Order states in one list and maps order-id over them.",
      },
    ],
    narration: [
      {
        stage: "source",
        md: "`Order` and `Action` use **indexed constructors** (`Ctor payload :returns ReturnType`) to pin each state (`Draft`, `Paid`, `Shipped`) in the type.",
      },
      {
        stage: "typecheck",
        md: "**Local GADT refinement**: matching `action` inside `apply` introduces `from = Draft` and `to = Paid` only within the `Pay` arm, without leaking equalities to sibling arms.",
      },
      {
        stage: "typecheck",
        md: "**Exhaustiveness pruning**: `add-item` only needs a `DraftOrder` arm because `PaidOrder` and `ShippedOrder` are uninhabited at `(Order Draft)`, while polymorphic `order-id` still requires all three.",
      },
      {
        stage: "evaluate",
        md: "Switch to **Invalid transition** to see `(apply (DraftOrder ...) (Ship ...))` fail in the typechecker, or **Existential list** to store heterogeneous `(Order s)` values in `(List SomeOrder)` via `PackOrder`.",
      },
    ],
  },
  {
    id: "pipes",
    group: "core",
    title: "The Pipe Operator Is a Library",
    tagline: "`->>` is a prelude macro, not syntax, so it expands away before typechecking.",
    badge: "live",
    source: pipesSource,
    passes: ["parse", "expand"],
    context: {
      label: "Prelude macro loaded before expansion",
      code: threadLastMacro,
    },
    narration: [
      {
        stage: "source",
        span: [29, 33],
        md: "`->>` looks like built-in syntax, but it is just a macro from the Forma prelude.",
      },
      {
        stage: "expand",
        md: "After expansion, the pipe is gone. What remains is ordinary function application that the later passes already understand.",
      },
    ],
  },
  {
    id: "hello",
    group: "core",
    title: "A Tiny Program",
    tagline: "Numbers and maps flow from source text into a concrete value.",
    badge: "live",
    source: helloSource,
    passes: ["parse", "evaluate"],
    narration: [
      {
        stage: "source",
        md: "Start with a small accounting expression. It is plain text, but every bracket and symbol will become structured data.",
      },
      {
        stage: "parse",
        md: "The read pass turns characters into an S-expression tree. Forma keeps spans, so every tree node still knows where it came from.",
      },
      {
        stage: "evaluate",
        md: "Evaluation runs the program in your browser and returns a map. The compiler did not need a server to understand or run this source.",
      },
    ],
  },
];

// Retired demo ids that shared links may still use.
const pipelineAliases: Readonly<Record<string, string>> = {
  grades: "full-pipeline",
};

export function getPipeline(id: string | undefined): PipelineDef {
  const resolved = id === undefined ? undefined : (pipelineAliases[id] ?? id);
  return pipelines.find((pipeline) => pipeline.id === resolved) ?? pipelines[0]!;
}

function preludeSection(marker: string): string | null {
  const start = PRELUDE_SOURCE.indexOf(marker);
  if (start === -1) return null;
  const macroName=marker.replace(/^;;\s*/, "");
  const macro=Effect.runSync(parseManyToSExpr(PRELUDE_SOURCE)).find(expr =>
    expr._tag==="List" && expr.items[0]?._tag==="Sym" && expr.items[0].name==="macro" &&
    expr.items[1]?._tag==="List" && expr.items[1].items[0]?._tag==="Sym" && expr.items[1].items[0].name===macroName);
  return macro ? PRELUDE_SOURCE.slice(start,macro.loc.end).trim() : null;
}

function effectSchemaTarget(source: string): string {
  const exprs = Effect.runSync(parseManyToSExpr(source));
  const result = mechanicsPackageableDeclarations(exprs, "effect-schema");
  if (!result.ok) {
    return JSON.stringify({ diagnostics: result.diagnostics }, null, 2);
  }
  return generateMechanicsEffectSchemaModule(result.declarations).code;
}

function effectTypeScriptTarget(source: string): string {
  const result = generateEffectProgram(source, { sourceId: "effect-ts" });
  if (!result.ok || result.code === undefined) {
    return JSON.stringify({ diagnostics: result.diagnostics }, null, 2);
  }
  return result.code;
}
