;; Regressions from adversarial testing. Each definition once generated
;; TypeScript that failed to typecheck or computed the wrong answer:
;; double negation, template escaping, binders captured by builtins,
;; prototype keys, shadowing, literal widening, matches on primitives and
;; error unions, builtins passed as functions, constants that call
;; functions at load time, and provide inside a layer method.
(type Role (Union :admin :member))
(type Member {:name String :role Role})
(error NotFound {:key String})
(error Forbidden {:user String})
(service
  Store
  (signature read (-> String (Effect String [NotFound Forbidden] [])))
  (signature save (-> Member (Effect Unit))))
(service Clock (signature now (Effect Int)))
(service Greeter (signature greet (-> String (Effect String))))
(signature neg-neg (-> Int Int))
(define neg-neg [x] (- (- x)))
(signature neg-literal Int)
(define neg-literal (- -1))
(signature answer Int)
(define answer (neg-neg 42))
(signature price-tag (-> String String))
(define price-tag [amount] (str "cost: $" "{amount} `" amount "`"))
(signature reset-key (-> (Map String Int) String (Map String Int)))
(define reset-key [counts key] (assoc (dissoc counts key) key 0))
(signature lookup (-> (Map String Int) String (Option Int)))
(define lookup [counts key] (get counts key))
(signature rebound (-> Int Int))
(define rebound [x] (let [x (+ x 1) x (* x 10)] x))
(signature shout-all (-> (List String) (List String)))
(define shout-all [names] (map upcase names))
(signature status-text (-> Int String))
(define status-text [code] (match code 200 "ok" 404 "missing" _ "other"))
(signature yes-no (-> Bool String))
(define yes-no [flag] (match flag true "yes" false "no"))
(signature invite (-> String (Effect Member [] [Store.save])))
(define
  invite
  [name]
  (do!
    [:let [member (Member {:name name :role "member"})] _ (Store.save member)]
    (succeed member)))
(signature explain (-> String (Effect String [] [Store.read])))
(define
  explain
  [key]
  (catch
    (Store.read key)
    (_ error)
    (succeed
      (match
        error
        (NotFound missing)
        (str "missing " (get missing :key))
        (Forbidden denied)
        (str "denied " (get denied :user))))))
(signature exclaim (-> String (Effect String [NotFound Forbidden] [Store.read])))
(define
  exclaim
  [key]
  (do! [value (Store.read key) :let [value (str value "!")]] (succeed value)))
(signature stamp (-> String (Effect String [] [Clock])))
(define stamp [name] (do! [time Clock.now] (succeed (str name "@" time))))
(layer ClockFixed :provides Clock (define now [] (succeed 7)))
(layer
  GreeterLive
  :provides
  Greeter
  (define greet [name] (provide (stamp name) ClockFixed)))

;; Second adversarial pass: literals in positions TypeScript does not type
;; from context, constants that reach other constants through functions,
;; and builtins used as values.
(type
  Shape
  (Tagged :tag kind (Circle {:radius Float}) (Square {:side Float})))
(signature default-role (Effect Role))
(define default-role (succeed "admin"))
(signature circles (-> (List Float) (Effect (List Shape))))
(define
  circles
  [radii]
  (for-each
    radii
    (fn
      [r]
      (if
        (> r 1)
        (succeed {:kind "Circle" :radius r})
        (succeed {:kind "Square" :side r})))))
(signature pair (Effect (Tuple Shape Role)))
(define pair (all [(succeed {:kind "Circle" :radius 1}) (succeed "member")]))
(signature roles (-> (List Role)))
(define roles [] (let [rs (: ["admin" "member"] (List Role))] rs))
(signature by-name (-> (Map String Member) (Map String Member)))
(define
  by-name
  [members]
  (let [next (assoc members "b" {:name "b" :role "member"})] next))
(signature largest (-> (List Float) (Effect Shape)))
(define
  largest
  [sizes]
  (stream-run-fold
    (stream-of sizes)
    (Shape {:kind "Square" :side 0})
    (fn [acc size] {:kind "Circle" :radius size})))
(signature lower-all (-> (List String) (List String)))
(define lower-all [names] (let [f downcase] (map f names)))
(signature scaled Int)
(define scaled (scale 3))
(signature scale (-> Int Int))
(define scale [x] (* x factor))
(signature factor Int)
(define factor 2)
