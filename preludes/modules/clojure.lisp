; clojure.lisp
; -----------------------------------------------------------------------------
; Clojure spellings over Forma semantics (RFC 0021, stage 0).
;
; An ordinary macro library for file modules. It lets code written with
; Clojure habits read as Forma: every macro expands to core Forma, so types,
; diagnostics, and artifacts are Forma's. It does not add Clojure semantics:
; `if` still needs a Bool, `nil` is not `None`, and numbers are Int or Float.
;
; Limits: `defn` takes one parameter vector (no multi-arity bodies) and drops
; a docstring or attribute map, because `define` has no docstring slot.
; -----------------------------------------------------------------------------
(import "./kernel.lisp" [-> ->>])
(export def defn defn- if-let when-let if-not when-not comment -> ->>)

;; def — bind a value to a name
;;
;; (def answer 42)
(macro (def name value) `(define ~name ~value))

;; defn — define a function from a parameter vector and a body
;;
;; (defn area "Rectangle area." [w h] (* w h))
;;
;; Parts before the parameter vector (a docstring, an attribute map) are
;; accepted and dropped.
(macro (defn name parts ...)
  (if (sexpr-vector? (first parts))
    `(define ~name (fn ~@parts))
    (if (sexpr-vector? (nth parts 1))
      `(define ~name (fn ~@(rest parts)))
      `(define ~name (fn ~@(rest (rest parts)))))))

;; defn- — module-private in Clojure; Forma modules export by name, so this
;; is `defn`
;;
;; (defn- helper [x] (+ x 1))
(macro (defn- name parts ...) `(defn ~name ~@parts))

;; if-let — bind Option values from left to right, stopping at the first None
;;
;; (if-let [n (Some 3)] (+ n 1) 0)
;; (if-let [x (Some 3) y (Some (+ x 2))] y 0)
(macro (if-let binding then else)
  (if (sexpr-vector? binding)
    (let [items (sexpr-items binding)
          step (fn [state item]
                 (let [body (first state)]
                   (if (= (count state) 1)
                     [body item]
                     (if (= (sexpr-sym-name item) nil)
                       (syntax-error "surface/invalid-form" "if-let expects a binding name" item)
                       [`(match ~(nth state 1) (Some ~item) ~body None None)]))))
          chain (reduce step [`(Some ~then)] (reverse items))]
      (if (empty? items)
        (syntax-error "surface/invalid-form" "if-let needs at least one binding" binding)
        (if (= (count chain) 2)
          (syntax-error "surface/invalid-form" "if-let needs a value after each name" binding)
          (if (= (count items) 2)
            `(match ~(nth items 1) (Some ~(first items)) ~then None ~else)
            ; The fallback sits outside all bindings, even when a name shadows
            ; an outer variable. Only the selected branch runs.
            `(match ~(first chain) (Some selected) selected None ~else)))))
    (syntax-error "surface/invalid-form" "if-let expects a binding vector" binding)))

;; when-let — run the body with the value inside Some, or return nil
;;
;; The body's type must be Unit, the type of nil, because None returns nil.
;;
;; (when-let [n (Some 3)] nil)
(macro (when-let binding body ...)
  (let [items (sexpr-items binding)]
    `(match ~(nth items 1) (Some ~(first items)) (do ~@body) None nil)))

;; if-not — inverse if
;;
;; (if-not (> 1 2) "small" "big")
(macro (if-not test then else) `(if ~test ~else ~then))

;; when-not — run the body when the test is false
;;
;; (when-not (> 1 2) "small")
(macro (when-not test body ...) `(if ~test nil (do ~@body)))

;; comment — ignore the enclosed forms
;;
;; (comment (launch-rockets))
(macro (comment forms ...) nil)
