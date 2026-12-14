; Intentionally incompatible Forma input for Card 0A negative control.
; Uses an Int value as an `if` condition: the Forma evaluator permits truthiness
; and evaluates `(bad-guard 5 2)` to `3`, while the Effect generator rejects it
; at check time with `typecheck/type-mismatch` (Expected Bool, found Int).

(: bad-guard (-> Int Int Int))
(define bad-guard [a n]
  (if a (- a n) a))
