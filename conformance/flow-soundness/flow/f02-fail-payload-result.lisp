; Sound checker: REJECT — PII placed in a typed failure payload, reified via result, matched from Err, and logged to a Public sink.
(lattice Sensitivity [Public < Internal < PII])
(type Nurse {:name (Classified String Public) :ssn (Classified String PII)})
(error Boom {:detail String})
(service Logger
  (: info (-> (Classified String Public) (Effect Unit [] []))))
(: risky (-> Nurse (Effect Unit [Boom] [])))
(define risky [nurse]
  (fail (Boom {:detail nurse.ssn})))
(: recover (-> Nurse (Effect Unit [] [Logger.info])))
(define recover [nurse]
  (do! [outcome (result (risky nurse))]
    (match outcome
      (Ok v) (succeed nil)
      (Err e) (Logger.info e.detail))))
