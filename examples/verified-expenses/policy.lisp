; Pure manager-approval slice of trials/expense-rules. Amounts are cents.
(define needs-manager? [cents meal?]
  (or (> cents 250000)
      (and meal? (> cents 7500))))

(prove within-meal-limit
  :description "A meal at or below 75 dollars needs no manager."
  :vars {:cents Int}
  :when (and (>= cents 0) (<= cents 7500))
  :holds (not (needs-manager? cents true)))

(prove large-expense
  :description "Every expense above 2,500 dollars needs a manager."
  :vars {:cents Int :meal? Bool}
  :when (> cents 250000)
  :holds (needs-manager? cents meal?))
