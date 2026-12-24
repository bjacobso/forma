; Pure scalar API rate-limiter and tenant quota policy.
; Single source of truth composed verbatim into the Forma evaluator,
; Effect 4 TypeScript generator, Z3 SMT solver, and Lean 4 prover.
;
; Inputs:
;   remaining  (Int)  - remaining quota units for the tenant in the current window
;   burstLimit (Int)  - maximum cost allowed for a single request
;   cost       (Int)  - requested quota units for this API call
;   suspended  (Bool) - whether the tenant is currently suspended
;
; Deny codes:
;   0 = Allowed
;   1 = TenantSuspended    (suspended is true)
;   2 = InvalidCost        (cost <= 0)
;   3 = BurstLimitExceeded (cost > burstLimit)
;   4 = QuotaExhausted     (cost > remaining)

(signature deny-code (-> Int Int Int Bool Int))
(define deny-code [remaining burstLimit cost suspended]
  (if suspended
    1
    (if (<= cost 0)
      2
      (if (> cost burstLimit)
        3
        (if (> cost remaining)
          4
          0)))))

(signature request-allowed? (-> Int Int Int Bool Bool))
(define request-allowed? [remaining burstLimit cost suspended]
  (= (deny-code remaining burstLimit cost suspended) 0))

(signature next-remaining (-> Int Int Int Bool Int))
(define next-remaining [remaining burstLimit cost suspended]
  (if (request-allowed? remaining burstLimit cost suspended)
    (- remaining cost)
    remaining))
