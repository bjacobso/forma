# Language

Forma is a typed Lisp for executable programs and domain languages. Types, schemas,
and form contracts use the same syntax. The reader keeps source identity and spans
for diagnostics, formatting, and structural editing.

## Values and expressions

The primitive types are `Unit`, `Bool`, `Int`, `Float`, `String`, `Keyword`, and
`Symbol`. Integers can be used where a `Float` is expected. Strings, keywords, and
quoted symbols are distinct values: `"ready"`, `:ready`, and `'ready` do not compare
equal. `nil` has type `Unit`.

`1` is Int; `1.0` and `1e0` are Float even when their value is integral.
`Number` and `Num` are rejected. Use `Int` or `Float` explicitly.
`+`, `-`, `*`, `min`, `max`, and `abs` return Int when all operands are Int,
otherwise Float. `/` always returns Float; `mod` requires Int operands and a
nonzero divisor. `floor`, `ceil`, and `round` return Int (`round` sends ties toward
positive infinity). Assignment from Int to Float is permitted without retagging
the value. Equality compares numeric values, so `(= 2 2.0)` is true; numeric
literal patterns distinguish their kinds.

Int uses JavaScript's safe range, −9007199254740991 through 9007199254740991.
Out-of-range literals and arithmetic results fail instead of wrapping. Float
uses IEEE 754, including NaN, infinities, and signed zero; division by zero follows
IEEE rules. NaN does not equal itself. Rounding nonfinite or out-of-range values
fails. Values print as `2` and `2.0`; `str` spells an integral Float as `2.`. Tagged host values retain their kinds; plain JSON erases them and
encodes nonfinite values as null. See the [numeric design decision](./design-decisions#distinct-int-and-float-values)
for engine and generated TypeScript boundaries.

Parentheses call a function or introduce a special form. Braces always contain
records or dictionaries. Square brackets contain lists; their elements share a
common type. Semicolons begin comments.

```lisp
(define greeting "Hello")
(define numbers [1 2 3])
(define person {:name "Ada" :age 36})
(+ person.age 1)
```

Dot access follows lexical bindings: `person.age` reads the `:age` field of
`person`. Service members such as `Clock.now` resolve through their service.
`get` accepts a computed key. Keyword keys and string keys retain their identity.

## Definitions and signatures

Use `define` for both values and functions. Parameters are patterns; signatures
are written separately with `:` and may precede or follow a definition in the
same module.

```lisp
(: increment (-> Int Int))
(define increment [value] (+ value 1))

(define distance [point]
  (+ point.x point.y))
(: distance (-> {:x Float :y Float} Float))
```

`fn` makes an anonymous function. `let` binds values in lexical scope. `if` requires
a `Bool` condition, and its branches must have a common type. `do` evaluates a
sequence and returns its final expression. Quote returns syntax without evaluating
it; quasiquote supports `~` and `~@` for substitution and splicing.

A keyword literal keeps its exact type: `:open` has type `:open`. Branches and
collections of different keywords infer their union. `Keyword` accepts any keyword,
including ones constructed at runtime.
When a literal constrains an unresolved function parameter or a value compared
with it, inference uses the literal's base type (`Keyword` for keywords).
This lets a lambda compare a `Keyword` record field with `:open` without
requiring that every record passed to it have exactly `:open` in that field.
Explicit literal and enum types still restrict the accepted values.

## Types are schemas

`type` names a shape. A record type has the same appearance as its values. Fields
are required by default. Choose the field contract according to what a reader
should be able to distinguish.

| Contract | May omit the key? | Accepted JSON IR values |
| --- | --- | --- |
| `String` | No | A string |
| `(Optional String)` | Yes | A string |
| `(Nullable String)` | No | A string or `null` |
| `(Optional (Nullable String))` | Yes | A string or `null` |
| `(Option String)` | No | `{"_tag":"None"}` or `{"_tag":"Some","value":"..."}` |

Use `Optional` directly on a record field or form argument. Use `Option` for a
value you can match, return from a function or store in a list. Reading an
optional field in a typed Forma record returns an `Option`. For example, the
coupon in this order reads as `None`.

```lisp
(type OrderId (Brand String))
(type Status (Union :pending :paid :shipped))
(type Order
  {:id OrderId :status Status :total-cents Int :coupon (Optional String)})

(: example Order)
(define example
  {:id (OrderId "order:1") :status :pending :total-cents 1200})
```

In a record checked against an expected type, an omitted optional field becomes
`None`, and a plain supplied value becomes `Some`. An existing `Option` stays an
`Option`. Schema and artifact encodings omit absent optional fields.

Use `assoc` to update several fields in one expression. For example,
`(assoc example :status :paid :total-cents 1000 :coupon None)` returns a
new order with the same ID and no coupon. Each key needs a value. Forma
evaluates the base once and applies the pairs from left to right. A repeated
key takes its last value, and each value must typecheck. Expressions that
refer to `example` still read the original order. Map keys can be computed.

Use `assoc-in` for a nested update. Each path is a nonempty vector. All
intermediate keys must name required record fields. The final key can also
be a computed map key. This function applies path/value pairs in order and
evaluates the base once. Resolve missing map entries and optional parents
with `match` or a default before updating them. The expansion uses the
built-in `get` and `assoc`, so keep both names available in scope.

```lisp
(type CartOrder {:coupon (Optional String)})
(type Cart {:order CartOrder :counts (Map String Int)})
(: clear-item (-> Cart String Cart))
(define clear-item [cart sku]
  (assoc-in cart [:order :coupon] None [:counts sku] 0))
```

In Effect programs, `None` removes an optional field. For an
`(Optional (Nullable String))` field, `(Some nil)` writes a present JSON null.

### Threading in Effect programs

In an expression, `->` inserts the previous result as the first argument
of each call. The expression `(-> n (- 2) (* 3))` means `(* (- n 2) 3)`.
Use `->>` when the collection comes last. A bare function name takes the
previous result as its only argument. With no steps, both forms return the
initial expression. In a type signature, `->` still declares a function type.

```lisp
(: positiveScores (-> (List Int) (List Int)))
(define positiveScores [scores]
  (->> scores
       (filter (fn [score] (> score 0)))
       (map (fn [score] (-> score (- 1) (* 3))))))
```

### Record bindings in Effect programs

Bind fields with `{:keys [x y]}` or rename them with `{:x left :y right}`.
In a destructuring `let`, `:as` names the original record. The source
expression runs once. In a tagged record pattern, bind names or use `_`.
To test a field against a literal, bind it first and compare it in the body.

```lisp
(type Receipt (Tagged (Reply {:code Int}) (Failed {:message String})))
(: replyCode (-> (Option Receipt) Int))
(define replyCode [receipt]
  (match receipt
    (Some (Reply {:keys [code]})) code
    _ 0))
```

The wildcard handles both `None` and a different receipt tag. For more
than one nested arm, match the option first and then match its payload.

### Dependent Option lookups

In a single-source Effect program you can write
`(if-let [task (findTask id) owner (lookupOwner task.placement)] owner.name "Unknown")`.
In file modules import `if-let` from `forma:clojure`. Each name binds the value
inside a `Some`. Bindings run once from left to right, so `lookupOwner` runs
only if the task exists. The first `None` selects the fallback in the original
scope. The success branch sees all the names. Both branches return the same type.

Presence is independent of the payload. `(Some false)`, `(Some 0)` and a
nullable `(Some nil)` all select the success branch. Use separate matches
when each missing input needs a different error.

### Migrating field contracts from 0.18

For each raw Forma source, import `migrateOptionalFields` from
`@forma-language/forma/node` and call `migrateOptionalFields(source)`. Review
the returned `edits` (UTF-16 offsets into the input) before writing the
returned `source`. This helper rewrites direct record fields in top-level type,
class, error and signature declarations, and in form types. It leaves standalone
options and function results intact. Review aliases, macros and forms generated
by other code manually. Run it once on old sources only. A required field that
intentionally stores an Option has the same spelling as an old omittable field.

Regenerate schemas and SDKs and replay examples. In generated Effect SDKs the
IR carries the JSON tags above. The standalone Effect schema generator uses
`Schema.Option` for computational options. Form hooks see bare optional inputs
and `nil` for missing arguments. In a form body use `(Some nil)` to explicitly
supply null to an optional JSON or nullable field. Bare `nil` in an optional
output position retains the existing omission convention. At the SDK boundary
pass `null` for a present JSON null and omit the key for absence.

`(Brand T)` takes its nominal name from the declaration. Two brands of the same
underlying type remain distinct. `(List T)` describes a homogeneous list.
`(Map K V)` describes a dictionary: keys may be strings, string brands, or a finite
union of keyword or string literals. Dictionary lookup returns `(Option V)`.

```lisp
(: scores (Map String Int))
(define scores {"Ada" 10 "Grace" 12})
(match (get scores "Ada")
  (Some score) score
  None         0)
```

An open record includes a row variable after `&`, as in `{:name String & row}`.
Generic aliases name their parameters: `(type (Box a) {:value a})`.

Ordinary type aliases and signatures can compute closed record shapes:

```lisp
(type Person {:name String :age Int})
(type Name (Pick Person [:name]))
(type PublicPerson (Omit Person [:age]))
(type Identified (Merge {:id String} PublicPerson))
```

`Pick` keeps the listed fields; `Omit` removes them. Their second argument
must be a literal vector of distinct keywords, and every listed field must
exist. Empty vectors are allowed. `Merge` combines records with disjoint
fields; overlapping names are errors even when their types agree. Aliases
and nested operations are supported, and retained field types may be
polymorphic. The checker requires known, closed outer record shapes: operations
on whole-record variables or open rows report an error. These are type
operations; they do not project or merge values or generate Effect schemas.
Open-row disjointness constraints are not implemented.
For computed record annotations, supply optional fields explicitly as `Some`
or `None`; implicit wrapping and filling currently require explicit record
type syntax.

### Intersection types

`(& A B ...)` (or `(Intersect A B ...)`) combines two or more types:

```lisp
(type Timestamped {:created-at String :updated-at String})
(type Named {:name String})
(type Auditable (& Timestamped Named))
```

For records, an intersection merges fields across all members (resolving aliases)
and reports a `typecheck/intersection-conflict` diagnostic if two members declare
the same field with incompatible types. A value of type `(& A B)` is assignable to
both `A` and `B`, and a record satisfying both `A` and `B` is assignable to
`(& A B)`. Record intersections also compile to merged Effect `Schema.Struct`
codecs, TypeScript intersection types, and JSON Schema objects. Open-row record
syntax (`{:a Int & r}`) remains distinct from list-form intersections `(& A B)`.

Function intersections express overloaded signatures:

```lisp
(: id-overload (& (-> Int Int) (-> String String)))
```

Calling an overloaded function selects the matching overload branch from the
argument types (including literal refinements such as `:pattern`).

## Unions and tagged values

`Union` accepts types or literal values and has no discriminator. `Tagged` declares
constructors. Capitalized constructor names distinguish them from lowercase
binding patterns.

```lisp
(type Shape (Tagged (Circle {:radius Float}) (Square {:side Float}) Point))
(: area (-> Shape Float))
(define area [shape]
  (match shape
    (Circle {:radius radius}) (* 3.14159 radius radius)
    (Square {:side side})     (* side side)
    Point                    0))
```

Constructors belong to their type. `Shape.Circle` is always explicit. Bare
constructors resolve from the expected type when needed. In a match on
`row.pair.left`, the declared type of the field can identify the constructor
even when another type has a case with the same name. This also works with
`(get pair :left)` on a record. A map lookup still returns an Option.
The discriminator is
`:_tag` by default; `(Tagged :tag kind ...)` selects another field. Record payloads
merge into the tagged record; scalar payloads occupy `:value`.
Inline record payloads must be closed and must not declare the discriminator
field. A conflicting field or an open payload tail reports a located error.

`class` and `error` declare named record types with the same field syntax. Errors
have a discriminator derived from their name and may appear in Effect error sets.

```lisp
(class Customer {:name String})
(error OrderNotFound {:id OrderId})
(error Timeout)
```

### Indexed constructors (GADTs) and existentials

`Tagged` constructors may specify an explicit return type with `:returns` to index a
parameterized type: `(Ctor Field1 ... :returns ReturnType)` (including nullary
constructors such as `(Empty :returns (Vec Zero a))`).

```lisp
(type Draft (Tagged Draft))
(type Paid (Tagged Paid))

(type (Order s)
  (Tagged
    (DraftOrder {:id Int :total Int} :returns (Order Draft))
    (PaidOrder {:id Int :total Int :receipt String} :returns (Order Paid))))

(type (Action from to)
  (Tagged
    (Pay String :returns (Action Draft Paid))))

(: pay (-> (Order Draft) String (Order Paid)))
(define pay [order receipt]
  (match order
    (DraftOrder d) (PaidOrder {:id d.id :total d.total :receipt receipt})))

(: apply (-> (Order from) (Action from to) (Order to)))
(define apply [order action]
  (match action
    (Pay receipt) (pay order receipt)))
```

Matching an indexed constructor refines the scrutinee's type parameters locally
within that `match` arm without leaking equalities to sibling arms or outside
the `match`. Constructors whose return type cannot unify with the scrutinee's
type are pruned from exhaustiveness checks (so `pay` only matches `DraftOrder`),
while polymorphic functions over `(Order s)` still must cover every constructor.

A lowercase type variable that appears in a constructor's payload fields but not
in its `ReturnType` is existentially quantified:

```lisp
(type SomeOrder
  (Tagged
    (PackOrder (Order s) :returns SomeOrder)))
```

Unpacking `PackOrder` in a `match` introduces a fresh rigid type variable for
`s` scoped to that arm; values of type `(Order s)` can be passed to polymorphic
functions such as `order-id`, and returning the unpacked existential directly is
rejected as skolem escape.

In Effect programs (`generateEffectProgram` and `:effect` / `:run`), indexed
`Tagged` types elaborate to an erased Effect 4 `Schema.Union` runtime codec
alongside an indexed TypeScript union type (`Order<S = unknown>`) that narrows
concrete states (`Order<"paid">`) directly in strict TypeScript.

### Open polymorphic variants

Complementing open records (`{:name String & r}`), Forma supports structural
open and closed polymorphic variants without requiring a prior `type` or
`error` declaration:

```lisp
;; Open variant type (row tail `e`) and closed variant type
(: find-user (-> String (Variant (NotFound {:id String}) (Ok {:name String}) & e)))
(define find-user [id]
  (if (= id "0")
    (variant :NotFound {:id id})
    (variant :Ok {:name "Ada"})))

;; Composes with another variant-producing function automatically via row unification
(define fetch-user [id]
  (if (= id "slow")
    (variant :Timeout "upstream timed out")
    (find-user id)))
```

`(variant :Tag payload)` (or nullary `(variant :Ok)`) infers an open variant row
`(Variant (Tag PayloadType) & r)` that unifies with any larger variant type
containing `Tag`. `match` narrows payload types per arm, enforces exhaustiveness
against closed `(Variant ...)` types, and requires a fallback `_` arm for open
variants. Both the evaluator and bytecode VM support structural variants.
Effect 4 TypeScript / Schema lowering for structural `Variant` types remains
planned (see [RFC 0030](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0030-open-polymorphic-variants.md)).

### Lightweight dependent functions (Pi types)

Function signatures may name finite-domain parameters with `[name Type]` and
compute the return type (or `Effect` success type) by matching on that parameter:

```lisp
(type (Order s)
  (Tagged
    (Draft     {:id String :total Int}                 :returns (Order :draft))
    (Paid      {:id String :total Int :receipt String} :returns (Order :paid))
    (Cancelled {:id String}                            :returns (Order :cancelled))))

(: transition (-> (Order :draft) [action (Union :pay :cancel)]
  (match action
    :pay (Order :paid)
    :cancel (Order :cancelled))))

(define transition [order action]
  (match action
    :pay (match order (Draft {:id id :total total}) (Paid {:id id :total total :receipt "rcpt"}))
    :cancel (match order (Draft {:id id}) (Cancelled {:id id}))))
```

Type-level `match` must reference an in-scope dependent parameter and cover its
finite literal domain (or include a `_` fallback arm). Checking a function body
against a Pi signature refines the expected return type in each `match` arm,
while calling a Pi function with a concrete literal (such as `(transition order :pay)`)
reduces the return type to that branch (`(Order :paid)`). Calling with a union
value reduces to the `Union` of matching branches (or preserves `(match ...)`
when delegating from an enclosing Pi function).

In Effect programs, Pi functions and operations elaborate to generic TypeScript
functions with conditional return types (`<Action extends "pay" | "cancel">(..., action: Action): Action extends "pay" ? Order<"paid"> : Order<"cancelled">`).

## Patterns

`fn`, `define`, `let`, `match`, and `catch` share pattern conventions. Lowercase
names bind, `_` ignores a value, literals compare values, and capitalized names
match constructors. Records and vectors destructure their members. `&` captures
remaining members or elements, and `:as` retains the whole matched value.
Record patterns, including `{:keys [name]}`, require their named keys to exist;
missing keys do not bind to `nil`. Use `(get record :name)` when absence should
return `nil` during evaluation. A statically known record must contain the key
for typed access; a dictionary lookup has type `(Option V)`.

A `match` on a closed tagged type must cover every constructor; missing
constructors are errors in both the kernel and Effect checkers. Use a final
`_` arm to explicitly handle the remaining cases.

```lisp
(define first-name [{:name name}] name)
(let [[first & rest] [1 2 3]] first)
(match (Some 7) (Some value) value None 0)
```

## Effects

An Effect type is `(Effect Success [Errors] [Requirements])`; omitted sets are
empty. Definitions with Effect signatures use ordinary `define`. A zero-argument
Effect is a value.

Inside an Effect operation, you can write ordinary **direct-style** Forma
(`let`, sequential bodies, `if`, `match`, and nested calls) without `do!` or
`pure`:

```lisp
(error NotFound {:id String})
(service Users (: find (-> String (Effect {:name String :email String} [NotFound]))))
(service Mailer (: send (-> String String (Effect Unit))))

(: checkout (-> String (Effect String [NotFound] [Users.find Mailer.send])))
(define checkout [id]
  (let [user (Users.find id)]
    (Mailer.send user.email "Receipt")
    user.name))
```

The compiler lifts only effectful calls into `Effect.gen` + `yield*`, keeping
pure subexpressions as plain JavaScript with zero fiber overhead. A pure final
expression returns cleanly without `(pure ...)`.

The unified `handle` form discharges both local service requirements
(tail-resumptive via `(resume val)` or direct return) and typed failures
(`(fail Err [e] recovery)`) in one expression:

```lisp
(error NotFound {:id String})
(service Users (: find (-> String (Effect {:name String :email String} [NotFound]))))
(service Mailer (: send (-> String String (Effect Unit))))

(: checkout-safe (-> String (Effect String)))
(define checkout-safe [id]
  (handle
    (let [user (Users.find id)]
      (Mailer.send user.email "Receipt")
      user.name)
    (Users.find [uid] (resume {:name "Ada" :email "ada@example.com"}))
    (Mailer.send [_to _body] (resume nil))
    (fail NotFound [e] (str "missing: " e.id))))
```

Service clauses lower to `Effect.provideService` and `fail` clauses lower to
`Effect.catchTag` in the Effect 4 TypeScript backend (and execute in-process in
`runEffectProgram`). Explicit `do!`, `:let`, `pure`, `catch`, `provide`, and
top-level `layer` forms remain fully supported for backwards compatibility.
Effect 4 TypeScript is the first compilation backend; future zero-overhead
evidence-passing JavaScript and Perceus-FBIP native/Wasm backends are planned
(see [RFC 0003](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0003-direct-style-effects.md)).
See the [Effect reference](/effect/reference) for resources, concurrency,
recovery, and generated TypeScript.

## Typed forms

A form is a function from syntax to a declared IR type. Its pattern specifies
positional arguments, trailing keyword options, and repeated child forms. Its
hole types specify how those arguments parse and check.

```lisp
(type GreetingIR {:kind "Greeting" :name Symbol :message String :doc (Optional String)})
(form (greeting name message {:keys [doc]})
  "Declare a greeting."
  :types {:name (Declares Greeting) :message String :doc (Optional String)}
  :ir GreetingIR
  {:kind "Greeting" :name name :message message :doc doc})

(greeting welcome "Hello" :doc "Shown on arrival")
```

| Hole type | Meaning |
| --- | --- |
| `(Declares T)` | Introduces a declaration name of type `T` |
| `(Refers T)` | Resolves a name to a declaration of type `T` |
| `String`, `Int`, `Float`, `Symbol`, `Keyword` | Parses a literal |
| `Type` | Parses a type expression |
| `(Expr T)` | Checks an expression at `T` |
| `(Record T)` | Supplies record members with type `T` |
| `(List child)` | Parses child forms and supplies their IR values |
| `(Optional H)` | Allows an absent hole |

A pattern ending in `child ...` accepts zero or more children. A `:scope` function
provides bindings while checking a chosen hole. `:check` returns diagnostics;
`:type` supplies a result type or computes one from the holes. Projection bodies
are ordinary Forma expressions. The declared IR type checks their output and
provides the schema used at the artifact boundary.

An optional positional `(Optional String)` hole can hold a docstring; omitting it
leaves the next non-string argument for the following hole. Scope signatures
quantify their type, row, and effect variables independently at each use.
Checks can attach diagnostics to nested authored syntax using `:at`, and form
hooks can inspect declarations and aliases with `declarations-of` and
`type-definition`. See [Writing a form](./writing-a-form.md) for diagnostic paths,
reflection result shapes, and examples.

## Domain declarations

Entities use short field names and derive attribute namespaces. References use
`(Id Entity)`; an optional entity attribute uses `(Optional T)`.

```lisp fragment
(entity Department {:name String})
(entity Employee
  {:name String :department (Id Department) :active (Optional Bool)})
(seed Employee "employee:ada"
  {:name "Ada" :department "department:engineering"})
(query people :from Employee :where (= name "Ada") :select [name])
```

Inside a query, fields from the `:from` entity enter the predicate scope. Predicates
must have type `Bool`. Seed and link records check their field names, values, and
required fields against the referenced entity or relation.

## Structural tools

Forma's formatter and editor share the reader's lossless syntax tree. Diagnostics
refer to author spans, including expressions produced through macros.
