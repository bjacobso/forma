; prelude/types.lisp
; -----------------------------------------------------------------------------
; Layer 1 of the Order Fulfillment & SLA Workflow prelude stack.
; Declares shared IR types and foundational forms (`role` and `stage`).
; Forms in `prelude/workflow.lisp` reference `RoleDecl` and `StageDecl`
; declared here across file boundaries.
; -----------------------------------------------------------------------------

(type RoleIR {:kind "Role" :name Symbol :level Int})
(type StageIR {:kind "Stage" :name Symbol :owner Symbol :max-hours Int})

(form (role name level)
  "Declares an approval or operational role with an authority level from 1 to 5."
  :examples [[(role ops 1) (role vp 5)]]
  :rejects [
    ["(role intern 0)" "orders/invalid-role-level" :repair "Clamp level to 1" :becomes "(role intern 1)"]
    ["(role exec 9)" "orders/invalid-role-level" :repair "Clamp level to 5" :becomes "(role exec 5)"]
    ["(role dup 1)\n(role dup 2)" :elaborate/duplicate-declaration]
  ]
  :types {:name (Declares RoleDecl) :level Int}
  :ir RoleIR
  :check (fn [{:keys [level]}]
    (if (< level 1)
      [(diag/error
         :code :orders/invalid-role-level
         :message "Role authority level must be between 1 and 5."
         :slot :level
         :repair {:title "Clamp level to 1" :confidence :likely :new-text "1"})]
      (if (> level 5)
        [(diag/error
           :code :orders/invalid-role-level
           :message "Role authority level must be between 1 and 5."
           :slot :level
           :repair {:title "Clamp level to 5" :confidence :likely :new-text "5"})]
        [])))
  :emit (fn [ir]
    `{:kind "Role"
      :name ~(str (get ir :name))
      :level ~(get ir :level)})
  {:kind "Role" :name name :level level})

(form (stage name owner max-hours)
  "Declares an order fulfillment stage owned by a declared role with a positive hour budget."
  :examples [[(role ops 1) (stage received ops 4)]]
  :rejects [
    ["(role ops 1)\n(stage received ops 0)" "orders/nonpositive-sla" :repair "Set max-hours to 1" :becomes "(role ops 1)\n(stage received ops 1)"]
    ["(stage orphan ghost 4)" "elaborate/hole-type"]
  ]
  :types {:name (Declares StageDecl) :owner (Refers RoleDecl) :max-hours Int}
  :ir StageIR
  :check (fn [{:keys [max-hours]}]
    (if (<= max-hours 0)
      [(diag/error
         :code :orders/nonpositive-sla
         :message "Stage max-hours must be a positive integer."
         :slot :max-hours
         :repair {:title "Set max-hours to 1" :confidence :likely :new-text "1"})]
      []))
  :emit (fn [ir]
    `{:kind "Stage"
      :name ~(str (get ir :name))
      :owner ~(str (get ir :owner))
      :maxHours ~(get ir :max-hours)})
  {:kind "Stage" :name name :owner owner :max-hours max-hours})
