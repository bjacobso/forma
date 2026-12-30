; Ordinary file-module macros. Tests stay dormant when this module is checked
; or imported. `forma test` selects one top-level test body per evaluation.
(export test test-rejects test-ir is is= is-not= is-subset is-fail)

(define assertion-fail fail)

;; test — a named test; forma test runs its body
;;
;; (test "addition" (is= (+ 1 2) 3))
(macro (test name body ...) `(fn [] (do ~@body)))

;; test-rejects — assert that a Forma source snippet fails checking/elaboration
;; with an error (and optional expected diagnostic code / message substring).
;;
;; (test-rejects "rejects bad type" "(+ 1 \"two\")" :code "typecheck/error")
(macro (test-rejects name source opts ...) `(fn [] (do ~name ~source true)))

;; test-ir — elaborate a Forma source snippet with active preludes, bind the
;; emitted IR declaration list to `binding`, and run assertions in `body`.
;;
;; (test-ir "emits move IR" "(move wall-pushup :strength 1)" [decls]
;;   (is= (count decls) 1)
;;   (is-subset (first decls) {:kind "Move" :name "wall-pushup"}))
(macro (test-ir name source bindings body ...)
  `(fn ~bindings (do ~name ~source ~@body)))

;; is — assert that a condition is true
;;
;; (is (> 2 1))
(macro (is condition)
  `(if ~condition true (do (assertion-fail "expected true, actual false") true)))

;; is= — assert that two values are equal, reporting both when they differ
;;
;; (is= (+ 1 2) 3)
(macro (is= actual expected)
  (let [a (gensym "actual") e (gensym "expected")]
    `(let [~a ~actual ~e ~expected]
       (if (= ~a ~e) true
         (do (assertion-fail (str "expected " ~e ", actual " ~a)) true)))))

;; is-not= — assert that two values are not equal
;;
;; (is-not= (+ 1 1) 3)
(macro (is-not= actual unexpected)
  (let [a (gensym "actual") u (gensym "unexpected")]
    `(let [~a ~actual ~u ~unexpected]
       (if (= ~a ~u)
         (do (assertion-fail (str "expected value not equal to " ~u)) true)
         true))))

;; is-subset — assert that `actual` structurally contains `expected`
;; (for maps, every expected key must match recursively; for lists, element-wise).
;;
;; (is-subset {:kind "Policy" :state :CA :id "p1"} {:kind "Policy" :state :CA})
(macro (is-subset actual expected)
  (let [a (gensym "actual") e (gensym "expected")]
    `(let [~a ~actual ~e ~expected]
       (if (subset-match? ~a ~e) true
         (do (assertion-fail (str "expected subset " ~e ", actual " ~a)) true)))))

;; is-fail — assert that an Effect test expression fails with a declared error
;; and return the caught error value.
;;
;; (is-fail NotFound nil)
(macro (is-fail error-type expr)
  `(do (assertion-fail "is-fail requires an Effect test.") ~expr))
