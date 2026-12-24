; runtime.lisp
; -----------------------------------------------------------------------------
; Companion Effect 4 TypeScript operational module for advancing an order
; across fulfillment stages while enforcing self-transition and SLA checks.
; Compiles cleanly through `Mechanics.generateEffectProgram`.
; -----------------------------------------------------------------------------

(error SameStage {:stage String})
(error InvalidSla {:target-hours Int})
(error OrderStoreFailure {:reason String})

(type OrderState {:order-id String :stage String :elapsed-hours Int})
(type AdvanceResult {:order-id String :from-stage String :to-stage String :sla-breached Bool})

(service OrderStore
  (signature record-transition (-> AdvanceResult (Effect Bool [OrderStoreFailure]))))

(signature advance-order (-> OrderState String Int (Effect AdvanceResult [SameStage InvalidSla OrderStoreFailure] [OrderStore.record-transition])))
(define advance-order [order next-stage sla-hours]
  (if (<= sla-hours 0)
    (fail (InvalidSla {:target-hours sla-hours}))
    (if (= order.stage next-stage)
      (fail (SameStage {:stage next-stage}))
      (let [breached (> order.elapsed-hours sla-hours)
            result {:order-id order.order-id
                    :from-stage order.stage
                    :to-stage next-stage
                    :sla-breached breached}
            _ (OrderStore.record-transition result)]
        result))))
