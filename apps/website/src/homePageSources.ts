/**
 * The staffing example the docs homepage walks through, one source per tool it
 * is shown in. `docsSnippets.ts` writes these to `docs/snippets/home`, and the
 * workbench serves the payroll program as its `payroll` example.
 */

/** A small compliance library: the documents it knows and the keyword accounts use. */
export const librarySource = `;; The documents this library knows, and the one keyword accounts use
(type DocumentKey (Union "irs.w-4-2026" "client.site-safety"))
(type RequirementIR {:kind "Requirement" :name Symbol :document DocumentKey :assignee String})

(form (requirement name {:keys [document assignee]})
  "Declare one document a placement owes, and who completes it."
  :examples [[(requirement tax :document "irs.w-4-2026" :assignee "employee")]]
  :rejects [
    ["(requirement bad :document \\"irs.w-4-2026\\" :assignee \\"\\")"
     :onboarding/empty-assignee
     :repair "Set assignee to \\"employee\\""
     :becomes "(requirement bad :document \\"irs.w-4-2026\\" :assignee \\"employee\\")"]
  ]
  :types {:name (Declares Requirement) :document DocumentKey :assignee String}
  :ir RequirementIR
  :check (fn [{:keys [assignee]}]
    (if (= assignee "")
      [(diag/error :code :onboarding/empty-assignee
         :slot :assignee
         :message "a requirement needs someone to complete it"
         :repair {:title "Set assignee to \\"employee\\""
                  :confidence :safe
                  :edits [{:at :assignee :new-text "\\"employee\\""}]})]
      []))
  {:kind "Requirement" :name name :document document :assignee assignee})`;

/** An account written in that library's vocabulary. */
export const accountSource = `;; Two documents every placement at this client owes
(requirement tax-withholding :document "irs.w-4-2026" :assignee "employee")
(requirement site-safety :document "client.site-safety" :assignee "employee")`;

/** Releasing a cleared worker to payroll, with its failures and capabilities in the type. */
export const payrollSource = `(type WorkerId (String :pattern "^w-[0-9]+$" :min-length 3))

(error PayrollUnavailable {:message String})
(error NotCleared {:reason String})

(service Payroll
  (signature enroll (-> String (Effect Unit [PayrollUnavailable] []))))

(signature release-to-payroll
  (-> WorkerId Bool
    (Effect WorkerId [NotCleared PayrollUnavailable] [Payroll.enroll])))
(define release-to-payroll [worker cleared]
  (if cleared
    (do! [_ (Payroll.enroll worker)]
      (succeed worker))
    (fail (NotCleared {:reason "requirements outstanding"}))))`;

/** The same program with the payroll capability missing from the signature. */
export const payrollUndeclaredSource = payrollSource.replace("[Payroll.enroll])))", "[])))");
