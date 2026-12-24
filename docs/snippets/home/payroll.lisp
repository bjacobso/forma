(type WorkerId (String :pattern "^w-[0-9]+$" :min-length 3))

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
    (fail (NotCleared {:reason "requirements outstanding"}))))
