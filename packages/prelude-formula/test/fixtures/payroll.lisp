; A neutral shift-pay vocabulary whose computed values are spreadsheet formulas.
(type ShiftKind (Union "day" "night"))
(type Shift {:kind ShiftKind :hours Int :rate Float :site String :bonus (Option Float) :starts DateTime :tags (List String)})

(type ComputedIR {:kind "Computed" :name Symbol :formula FormulaText})
(form (computed name formula)
  "A named value computed from the shift by a formula; its type is the formula's result type."
  :types {:name (Declares Computed) :formula (Embedded "formula")}
  :scope {:formula (fn [holes] {:shift (quote Shift)})}
  :type (fn [holes] (embedded/type :formula))
  :ir ComputedIR
  {:kind "Computed" :name name :formula {:text formula :reads (embedded/paths :formula)}})

(type VisibleIR {:kind "Visible" :when String})
(form (visible-when condition)
  "Shows a field while a formula holds; the slot expects a Bool."
  :types {:condition (Embedded "formula" Bool)}
  :scope {:condition (fn [holes] {:shift (quote Shift)})}
  :ir VisibleIR
  {:kind "Visible" :when condition})

(type AlertIR {:kind "Alert"})
(form (alert-when condition)
  "A Forma expression over computed values."
  :types {:condition (Expr Bool)}
  :ir AlertIR
  {:kind "Alert"})
