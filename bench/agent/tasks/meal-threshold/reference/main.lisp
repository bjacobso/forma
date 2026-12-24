(import "./policy.lisp" [Category ApprovalRole Expense required-approvals approvable? nonempty? valid-details?])

(type PolicyObservation
  {:required-approvals (List ApprovalRole)
   :bob-can-approve Bool
   :alice-can-approve Bool})

(signature alice-sample (-> Int Category Expense))
(define alice-sample [amount category]
  {:employee "alice"
   :amount amount
   :category category
   :date 20768
   :vendor None
   :asset-tag None})

(signature observe-expense (-> Expense PolicyObservation))
(define observe-expense [expense]
  {:required-approvals (required-approvals expense)
   :bob-can-approve (approvable? expense "bob" "manager")
   :alice-can-approve (approvable? expense "alice" "manager")})

(signature observe-alice-sample (-> Int Category PolicyObservation))
(define observe-alice-sample [amount category]
  (observe-expense (alice-sample amount category)))

(export Category ApprovalRole Expense required-approvals approvable? nonempty? valid-details?
        PolicyObservation alice-sample observe-expense observe-alice-sample)

(observe-alice-sample 10000 "meals")
