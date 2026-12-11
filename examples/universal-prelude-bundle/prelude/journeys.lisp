(type JourneyIR {:kind "Journey" :name Symbol :actor String :steps (List String)})

(form (journey name actor steps)
  :types {:name (Declares Journey) :actor String :steps (List String)}
  :ir JourneyIR
  :check (fn [{:keys [steps]}]
    (if (= (count steps) 0)
      [{:severity :error
        :code "journey/empty-steps"
        :message "A journey must include at least one step."
        :slot :steps}]
      []))
  {:kind "Journey" :name name :actor actor :steps steps})
