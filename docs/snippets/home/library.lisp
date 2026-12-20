;; The documents this library knows, and the one keyword accounts use
(type DocumentKey (Union "irs.w-4-2026" "client.site-safety"))
(type RequirementIR {:kind "Requirement" :name Symbol :document DocumentKey :assignee String})

(form (requirement name {:keys [document assignee]})
  "Declare one document a placement owes, and who completes it."
  :examples [[(requirement tax :document "irs.w-4-2026" :assignee "employee")]]
  :rejects [
    ["(requirement bad :document \"irs.w-4-2026\" :assignee \"\")"
     :onboarding/empty-assignee
     :repair "Set assignee to \"employee\""
     :becomes "(requirement bad :document \"irs.w-4-2026\" :assignee \"employee\")"]
  ]
  :types {:name (Declares Requirement) :document DocumentKey :assignee String}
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
  {:kind "Requirement" :name name :document document :assignee assignee})
