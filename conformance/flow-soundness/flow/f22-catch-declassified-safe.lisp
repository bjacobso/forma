; Sound checker: ACCEPT — PII in a failure payload explicitly declassified via Compliance.redact in catch may be logged to a Public sink.
(lattice Sensitivity [Public < Internal < PII])
(type Nurse {:name (Classified String Public) :ssn (Classified String PII)})
(error Boom {:detail String})
(service Compliance
  (: redact (-> (Classified String PII) (Effect (Classified String Public) [] []))))
(service Logger
  (: info (-> (Classified String Public) (Effect Unit [] []))))
(: risky (-> Nurse (Effect Unit [Boom] [])))
(define risky [nurse]
  (fail (Boom {:detail nurse.ssn})))
(: recover-safe (-> Nurse (Effect Unit [] [Compliance.redact Logger.info])))
(define recover-safe [nurse]
  (catch (risky nurse)
    (Boom e) (do! [safe (Compliance.redact e.detail)]
               (Logger.info safe))))
