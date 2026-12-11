(type AccountIR {:kind "Account" :name Symbol :tier String :maxSeats Int})

(form (account name tier max-seats)
  :types {:name (Declares Account) :tier String :max-seats Int}
  :ir AccountIR
  :check (fn [{:keys [tier max-seats]}]
    (let [tier-diags (if (if (= tier "free") true (if (= tier "pro") true (= tier "enterprise")))
                       []
                       [{:severity :error
                         :code "account/invalid-tier"
                         :message "Tier must be \"free\", \"pro\", or \"enterprise\"."
                         :slot :tier}])
          seat-diags (if (<= max-seats 0)
                       [{:severity :error
                         :code "account/invalid-seats"
                         :message "max-seats must be a positive integer."
                         :slot :max-seats}]
                       [])]
      (concat tier-diags seat-diags)))
  {:kind "Account" :name name :tier tier :maxSeats max-seats})
