; Pure scalar transfer transition for examples/verified-ledger.
; Single source of truth composed verbatim into the Forma evaluator,
; Effect 4 TypeScript generator, and Z3/Lean symbolic laws.
;
; Input order: (a = debitBefore, b = creditBefore, n = amount, s = sameAccount).
; Rejection codes:
;   0 = Success
;   1 = SameAccount       (s is true)
;   2 = InvalidAmount     (n <= 0)
;   3 = InsufficientFunds (n > a)

(signature rejection-code (-> Int Int Bool Int))
(define rejection-code [a n s]
  (if s
    1
    (if (<= n 0)
      2
      (if (> n a)
        3
        0))))

(signature transfer-allowed? (-> Int Int Bool Bool))
(define transfer-allowed? [a n s]
  (= (rejection-code a n s) 0))

(signature debit-delta (-> Int Int Bool Int))
(define debit-delta [a n s]
  (if (transfer-allowed? a n s) (- 0 n) 0))

(signature credit-delta (-> Int Int Bool Int))
(define credit-delta [a n s]
  (if (transfer-allowed? a n s) n 0))

(signature next-debit (-> Int Int Bool Int))
(define next-debit [a n s]
  (+ a (debit-delta a n s)))

(signature next-credit (-> Int Int Int Bool Int))
(define next-credit [a b n s]
  (+ b (credit-delta a n s)))

; Typed Effect 4 operational wrapper around the verbatim transition.lisp helpers.
; Translates scalar rejection codes to typed Effect failures and posts deltas atomically,
; without duplicating any arithmetic or funds-check business logic.

(error SameAccount {})
(error InvalidAmount {:amount Int})
(error InsufficientFunds {:available Int :amount Int})
(error HostRefused {:reason String})

(type Posting {:debit-delta Int :credit-delta Int})
(type TransferResult {:debit-after Int :credit-after Int :debit-delta Int :credit-delta Int})

(service LedgerHost
  (signature post (-> Posting (Effect Bool [HostRefused]))))

(signature execute-transfer (-> Int Int Int Bool (Effect TransferResult [SameAccount InvalidAmount InsufficientFunds HostRefused] [LedgerHost.post])))
(define execute-transfer [a b n s]
  (let [code (rejection-code a n s)]
    (if (= code 1)
      (fail (SameAccount {}))
      (if (= code 2)
        (fail (InvalidAmount {:amount n}))
        (if (= code 3)
          (fail (InsufficientFunds {:available a :amount n}))
          (let [d-delta (debit-delta a n s)
                c-delta (credit-delta a n s)
                _ (LedgerHost.post {:debit-delta d-delta :credit-delta c-delta})]
            {:debit-after (next-debit a n s)
             :credit-after (next-credit a b n s)
             :debit-delta d-delta
             :credit-delta c-delta}))))))
