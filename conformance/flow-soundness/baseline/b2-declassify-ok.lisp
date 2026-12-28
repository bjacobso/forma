; Sound checker: ACCEPT — PII passes through a declared declassification service before reaching an Internal sink.
(lattice Sensitivity [Public < Internal < PII])
(type Nurse {:name (Classified String Public) :ssn (Classified String PII)})
(service Compliance
  (: redact (-> (Classified String PII) (Effect (Classified String Internal) [] []))))
(service Logger
  (: info (-> (Classified String Internal) (Effect Unit [] []))))
(: log-nurse (-> Nurse (Effect Unit [] [Compliance.redact Logger.info])))
(define log-nurse [nurse]
  (do! [safe (Compliance.redact nurse.ssn)]
    (Logger.info safe)))
