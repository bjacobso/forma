(prove meal-above-limit
  :description "Every meal above 75 dollars needs a manager."
  :vars {:cents Int}
  :when (> cents 7500)
  :holds (needs-manager? cents true))
