; A neutral rota vocabulary whose eligibility rules are CEL expressions.
(type ShiftKind (Union "day" "night"))
(type Shift {:kind ShiftKind :hours Int :site String :note (Option String) :starts DateTime :tags (List String)})

(type RuleIR {:kind "Rule" :name Symbol :when CelText})
(form (rule name condition)
  "An eligibility rule over the shift; the condition must be a Bool."
  :types {:name (Declares Rule) :condition (Embedded "cel" Bool)}
  :scope {:condition (fn [holes] {:shift (quote Shift)})}
  :ir RuleIR
  {:kind "Rule" :name name :when {:text condition :reads (embedded/paths :condition)}})
