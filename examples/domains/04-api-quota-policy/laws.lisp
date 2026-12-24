; Symbolic safety laws for the API rate-limiter and tenant quota policy.
; Composed verbatim after policy.lisp and discharged by both Z3 and Lean 4.
;
; Admitted bounds:
;   0 <= remaining  <= 100000
;   0 <= burstLimit <= 10000
;   -10000 <= cost  <= 10000

(signature in-domain? (-> Int Int Int Bool))
(define in-domain? [remaining burstLimit cost]
  (and (>= remaining 0)
       (<= remaining 100000)
       (>= burstLimit 0)
       (<= burstLimit 10000)
       (>= cost -10000)
       (<= cost 10000)))

(prove quota-nonnegative
  :description "An admitted request never drives remaining tenant quota below zero."
  :vars {:remaining Int :burstLimit Int :cost Int :suspended Bool}
  :when (and (in-domain? remaining burstLimit cost)
             (request-allowed? remaining burstLimit cost suspended))
  :holds (>= (next-remaining remaining burstLimit cost suspended) 0))

(prove quota-exact-deduction
  :description "An admitted request deducts exactly cost from remaining quota."
  :vars {:remaining Int :burstLimit Int :cost Int :suspended Bool}
  :when (and (in-domain? remaining burstLimit cost)
             (request-allowed? remaining burstLimit cost suspended))
  :holds (= (next-remaining remaining burstLimit cost suspended)
            (- remaining cost)))

(prove burst-cap-enforced
  :description "No admitted request can exceed the configured per-request burst limit."
  :vars {:remaining Int :burstLimit Int :cost Int :suspended Bool}
  :when (and (in-domain? remaining burstLimit cost)
             (request-allowed? remaining burstLimit cost suspended))
  :holds (<= cost burstLimit))

(prove denial-preserves-quota
  :description "A denied request leaves remaining tenant quota completely unchanged."
  :vars {:remaining Int :burstLimit Int :cost Int :suspended Bool}
  :when (and (in-domain? remaining burstLimit cost)
             (not (request-allowed? remaining burstLimit cost suspended)))
  :holds (= (next-remaining remaining burstLimit cost suspended) remaining))
