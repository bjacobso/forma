; Pure symbolic laws (L1-L5) for examples/verified-ledger.
; Composed verbatim after examples/verified-ledger/transition.lisp.
;
; Scope: pure single-step transfer transition over the admitted integer domain.
; Host capability checks, storage atomicity, and external service refusals are
; intentionally outside these pure theorems.
;
; Variables:
;   a = debitBefore  (0 <= a <= 1000000)
;   b = creditBefore (0 <= b <= 1000000)
;   n = amount       (-1000000 <= n <= 1000000)
;   s = sameAccount  (Bool)

(: in-domain? (-> Int Int Int Bool))
(define in-domain? [a b n]
  (and (>= a 0)
       (<= a 1000000)
       (>= b 0)
       (<= b 1000000)
       (>= n -1000000)
       (<= n 1000000)))

(prove L1-eligibility-if
  :description "L1 (if, including n = a): if accounts are distinct and 0 < n <= a, transfer-allowed? holds."
  :vars {:a Int :b Int :n Int :s Bool}
  :when (and (in-domain? a b n)
             (not s)
             (> n 0)
             (<= n a))
  :holds (transfer-allowed? a n s))

(prove L1-reject-same-account
  :description "L1 (only-if, same account): if s is true, transfer-allowed? is false."
  :vars {:a Int :b Int :n Int :s Bool}
  :when (and (in-domain? a b n) s)
  :holds (not (transfer-allowed? a n s)))

(prove L1-reject-nonpositive
  :description "L1 (only-if, nonpositive amount): if n <= 0, transfer-allowed? is false."
  :vars {:a Int :b Int :n Int :s Bool}
  :when (and (in-domain? a b n) (<= n 0))
  :holds (not (transfer-allowed? a n s)))

(prove L1-reject-insufficient-funds
  :description "L1 (only-if, insufficient funds): if n > a, transfer-allowed? is false."
  :vars {:a Int :b Int :n Int :s Bool}
  :when (and (in-domain? a b n) (> n a))
  :holds (not (transfer-allowed? a n s)))

(prove L2-conservation
  :description "L2: on success, total balance is conserved and signed posting deltas sum to zero."
  :vars {:a Int :b Int :n Int :s Bool}
  :when (and (in-domain? a b n)
             (transfer-allowed? a n s))
  :holds (and (= (+ (next-debit a n s) (next-credit a b n s))
                 (+ a b))
              (= (+ (debit-delta a n s) (credit-delta a n s))
                 0)))

(prove L3-exact-amounts
  :description "L3: on success, debit decreases by exactly n, credit increases by exactly n, and deltas match."
  :vars {:a Int :b Int :n Int :s Bool}
  :when (and (in-domain? a b n)
             (transfer-allowed? a n s))
  :holds (and (= (next-debit a n s) (- a n))
              (= (next-credit a b n s) (+ b n))
              (= (debit-delta a n s) (- 0 n))
              (= (credit-delta a n s) n)))

(prove L4-bounds
  :description "L4: on success, resulting balances remain nonnegative and within single-step bounds."
  :vars {:a Int :b Int :n Int :s Bool}
  :when (and (in-domain? a b n)
             (transfer-allowed? a n s))
  :holds (and (>= (next-debit a n s) 0)
              (<= (next-debit a n s) 1000000)
              (>= (next-credit a b n s) 0)
              (<= (next-credit a b n s) 2000000)))

(prove L5-rejection-preserves
  :description "L5: on rejection, both balances are unchanged and both posting deltas are zero."
  :vars {:a Int :b Int :n Int :s Bool}
  :when (and (in-domain? a b n)
             (not (transfer-allowed? a n s)))
  :holds (and (= (next-debit a n s) a)
              (= (next-credit a b n s) b)
              (= (debit-delta a n s) 0)
              (= (credit-delta a n s) 0)))
