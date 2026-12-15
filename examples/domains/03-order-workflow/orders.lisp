; orders.lisp
; -----------------------------------------------------------------------------
; E-commerce order fulfillment and SLA approval workflow built on the stacked
; `prelude/types.lisp` + `prelude/workflow.lisp` preludes.
; -----------------------------------------------------------------------------

; Operational and approval roles (authority levels 1..5).
(role ops 1)
(role finance 3)
(role vp 5)

; Fulfillment stages with owning roles and maximum stage budgets (hours).
(stage received ops 4)
(stage verified finance 8)
(stage packed ops 12)
(stage shipped ops 24)

; Guarded workflow transitions between distinct stages.
(transition received verified :payment-cleared)
(transition verified packed :inventory-reserved)
(transition packed shipped :carrier-scanned)

; Stage SLA targets and escalation roles.
(sla intake-sla received 2 ops)
(sla fraud-review-sla verified 6 finance)
(sla warehouse-pack-sla packed 10 vp)
(sla dispatch-sla shipped 18 vp)
