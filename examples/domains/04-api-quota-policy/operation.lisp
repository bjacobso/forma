; Typed Effect 4 operational wrapper around policy.lisp.
; Composed verbatim after policy.lisp without duplicating quota arithmetic
; or admission checks.

(error TenantSuspended {})
(error InvalidCost {:cost Int})
(error BurstLimitExceeded {:cost Int :burst-limit Int})
(error QuotaExhausted {:remaining Int :cost Int})
(error MeterUnavailable {:reason String})

(type UsageCharge {:cost Int :remaining-after Int})
(type AdmissionResult {:allowed Bool :cost Int :remaining-after Int})

(service QuotaMeter
  (signature consume (-> UsageCharge (Effect Bool [MeterUnavailable]))))

(signature admit-request (-> Int Int Int Bool (Effect AdmissionResult [TenantSuspended InvalidCost BurstLimitExceeded QuotaExhausted MeterUnavailable] [QuotaMeter.consume])))
(define admit-request [remaining burstLimit cost suspended]
  (let [code (deny-code remaining burstLimit cost suspended)]
    (if (= code 1)
      (fail (TenantSuspended {}))
      (if (= code 2)
        (fail (InvalidCost {:cost cost}))
        (if (= code 3)
          (fail (BurstLimitExceeded {:cost cost :burst-limit burstLimit}))
          (if (= code 4)
            (fail (QuotaExhausted {:remaining remaining :cost cost}))
            (let [updated (next-remaining remaining burstLimit cost suspended)
                  _ (QuotaMeter.consume {:cost cost :remaining-after updated})]
              {:allowed true
               :cost cost
               :remaining-after updated})))))))
