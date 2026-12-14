; prelude/workflow.lisp
; -----------------------------------------------------------------------------
; Layer 2 of the Order Fulfillment & SLA Workflow prelude stack.
; Stacks on top of `prelude/types.lisp` and references `StageDecl` and
; `RoleDecl` across prelude files to declare transitions and SLAs.
; -----------------------------------------------------------------------------

(type TransitionIR {:kind "Transition" :from Symbol :to Symbol :guard Keyword})
(type SlaIR {:kind "Sla" :name Symbol :stage Symbol :target-hours Int :escalate-to Symbol})

(form (transition from to guard)
  "Declares a guarded workflow transition between two distinct fulfillment stages."
  :examples [
    [(role ops 1)
     (stage received ops 4)
     (stage verified ops 8)
     (transition received verified :payment-cleared)]
  ]
  :rejects [
    ["(role ops 1)\n(stage packed ops 6)\n(transition packed packed :always)" "orders/self-transition"]
    ["(role ops 1)\n(stage received ops 4)\n(transition received missing :always)" "elaborate/hole-type"]
  ]
  :types {:from (Refers StageDecl) :to (Refers StageDecl) :guard Keyword}
  :ir TransitionIR
  :check (fn [{:keys [from to]}]
    (if (= from to)
      [(diag/error
         :code :orders/self-transition
         :message "A transition cannot target the same stage as its source."
         :slot :to)]
      []))
  :emit (fn [ir]
    `{:kind "Transition"
      :from ~(str (get ir :from))
      :to ~(str (get ir :to))
      :guard ~(str (get ir :guard))})
  {:kind "Transition" :from from :to to :guard guard})

(form (sla name stage target-hours escalate-to)
  "Declares an SLA target in hours for a fulfillment stage and an escalation role."
  :examples [
    [(role ops 1)
     (role vp 5)
     (stage received ops 4)
     (sla intake-sla received 2 vp)]
  ]
  :rejects [
    ["(role ops 1)\n(role vp 5)\n(stage received ops 4)\n(sla bad-sla received 0 vp)" "orders/nonpositive-sla" :repair "Set target-hours to 1" :becomes "(role ops 1)\n(role vp 5)\n(stage received ops 4)\n(sla bad-sla received 1 vp)"]
    ["(role ops 1)\n(stage received ops 4)\n(sla bad-ref received 2 nobody)" "elaborate/hole-type"]
  ]
  :types {:name (Declares SlaDecl) :stage (Refers StageDecl) :target-hours Int :escalate-to (Refers RoleDecl)}
  :ir SlaIR
  :check (fn [{:keys [target-hours]}]
    (if (<= target-hours 0)
      [(diag/error
         :code :orders/nonpositive-sla
         :message "SLA target-hours must be a positive integer."
         :slot :target-hours
         :repair {:title "Set target-hours to 1" :confidence :likely :new-text "1"})]
      []))
  :emit (fn [ir]
    `{:kind "Sla"
      :name ~(str (get ir :name))
      :stage ~(str (get ir :stage))
      :targetHours ~(get ir :target-hours)
      :escalateTo ~(str (get ir :escalate-to))})
  {:kind "Sla" :name name :stage stage :target-hours target-hours :escalate-to escalate-to})
