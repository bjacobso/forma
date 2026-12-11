; Onboarding completion policy with symbolic safety proofs.
; Proved with @forma-language/prelude-symbolic and executed directly at runtime.

(type Employee
  {:review-required? Bool
   :review-done? Bool})

(define can-complete? [emp]
  (or (not emp.review-required?) emp.review-done?))

(prove review-required-blocks-completion
  :description "An employee requiring review cannot complete onboarding until review is done."
  :vars {:emp Employee}
  :when (and emp.review-required? (not emp.review-done?))
  :holds (not (can-complete? emp)))

(prove reviewed-employee-can-complete
  :description "An employee whose review is done can always complete onboarding."
  :vars {:emp Employee}
  :when emp.review-done?
  :holds (can-complete? emp))

(solve find-blocked-employee
  :description "Exhibit a concrete employee state that is blocked from completion."
  :vars {:emp Employee}
  :where (not (can-complete? emp)))
