;; The forms this library publishes, and the one keyword accounts use
(type FormKey (Union "irs.w-4-2026" "client.site-safety"))
(type RequirementIR {:kind "Requirement" :name Symbol :form FormKey :assignee String})

(form (requirement name {:keys [form assignee]})
  "Declare one form a placement owes, and who completes it."
  :examples [[(requirement tax :form "irs.w-4-2026" :assignee "employee")]]
  :rejects [
    ["(requirement bad :form \"irs.w-4-2026\" :assignee \"\")"
     :onboarding/empty-assignee
     :repair "Set assignee to \"employee\""
     :becomes "(requirement bad :form \"irs.w-4-2026\" :assignee \"employee\")"]
  ]
  :types {:name (Declares Requirement) :form FormKey :assignee String}
  :ir RequirementIR
  :check (fn [{:keys [assignee]}]
    (if (= assignee "")
      [(diag/error :code :onboarding/empty-assignee
         :slot :assignee
         :message "a requirement needs someone to complete it"
         :repair {:title "Set assignee to \"employee\""
                  :confidence :safe
                  :edits [{:at :assignee :new-text "\"employee\""}]})]
      []))
  {:kind "Requirement" :name name :form form :assignee assignee})
