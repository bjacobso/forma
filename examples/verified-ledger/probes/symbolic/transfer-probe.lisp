; Card 0B symbolic proof feasibility probe:
; Pure two-account single-step transfer with linear integer guards and a Boolean flag.
; Admitted single-step domain:
;   0 <= debitBefore <= 1000000
;   0 <= creditBefore <= 1000000
;   -1000000 <= amount <= 1000000

(define in-domain? [debitBefore creditBefore amount]
  (and (>= debitBefore 0)
       (<= debitBefore 1000000)
       (>= creditBefore 0)
       (<= creditBefore 1000000)
       (>= amount -1000000)
       (<= amount 1000000)))

(define transfer-eligible? [debitBefore amount sameAccount]
  (and (not sameAccount)
       (> amount 0)
       (<= amount debitBefore)))

(define debit-after [debitBefore amount sameAccount]
  (if (transfer-eligible? debitBefore amount sameAccount)
      (- debitBefore amount)
      debitBefore))

(define credit-after [debitBefore creditBefore amount sameAccount]
  (if (transfer-eligible? debitBefore amount sameAccount)
      (+ creditBefore amount)
      creditBefore))

(prove transfer-conservation
  :description "On an eligible transfer in the admitted domain, total balance is conserved."
  :vars {:debitBefore Int :creditBefore Int :amount Int :sameAccount Bool}
  :when (and (in-domain? debitBefore creditBefore amount)
             (transfer-eligible? debitBefore amount sameAccount))
  :holds (= (+ (debit-after debitBefore amount sameAccount)
               (credit-after debitBefore creditBefore amount sameAccount))
            (+ debitBefore creditBefore)))

(prove transfer-nonnegative
  :description "On an eligible transfer in the admitted domain, both resulting balances remain nonnegative."
  :vars {:debitBefore Int :creditBefore Int :amount Int :sameAccount Bool}
  :when (and (in-domain? debitBefore creditBefore amount)
             (transfer-eligible? debitBefore amount sameAccount))
  :holds (and (>= (debit-after debitBefore amount sameAccount) 0)
              (>= (credit-after debitBefore creditBefore amount sameAccount) 0)))
