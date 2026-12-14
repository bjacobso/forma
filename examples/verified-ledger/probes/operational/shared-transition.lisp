; Shared pure scalar transition definitions for Card 0A operational feasibility probe.
; Verbatim bytes are evaluated directly by Forma and composed into the Effect 4 wrapper.
; Input order: (a = debitBefore, b = creditBefore, n = amount, s = sameAccount).

(: rejection-code (-> Int Int Bool Int))
(define rejection-code [a n s]
  (if s
    1
    (if (<= n 0)
      2
      (if (> n a)
        3
        0))))

(: transfer-allowed? (-> Int Int Bool Bool))
(define transfer-allowed? [a n s]
  (= (rejection-code a n s) 0))

(: debit-delta (-> Int Int Bool Int))
(define debit-delta [a n s]
  (if (transfer-allowed? a n s) (- 0 n) 0))

(: credit-delta (-> Int Int Bool Int))
(define credit-delta [a n s]
  (if (transfer-allowed? a n s) (- n 0) 0))

(: next-debit (-> Int Int Bool Int))
(define next-debit [a n s]
  (if (transfer-allowed? a n s) (- a n) a))

(: next-credit (-> Int Int Int Bool Int))
(define next-credit [a b n s]
  (if (transfer-allowed? a n s) (+ b (credit-delta a n s)) b))
