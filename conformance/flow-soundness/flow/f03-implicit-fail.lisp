; Sound checker: REJECT — branching on PII to fail conditionally lets the catch handler leak the branch condition to a Public sink.
(lattice Sensitivity [Public < Internal < PII])
(type Nurse {:name (Classified String Public) :ssn (Classified String PII)})
(error Boom {:detail String})
(service Logger
  (: info (-> (Classified String Public) (Effect Unit [] []))))
(: probe (-> Nurse (Effect Unit [Boom] [])))
(define probe [nurse]
  (if (= nurse.ssn "000-00-0000")
    (fail (Boom {:detail "constant"}))
    (succeed nil)))
(: recover (-> Nurse (Effect Unit [] [Logger.info])))
(define recover [nurse]
  (catch (probe nurse)
    (Boom e) (Logger.info "ssn matched")))
