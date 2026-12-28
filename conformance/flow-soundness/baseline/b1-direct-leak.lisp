; Sound checker: REJECT (flow/level-violation) — direct PII value flows to an Internal sink without declassification.
(lattice Sensitivity [Public < Internal < PII])
(type Nurse {:name (Classified String Public) :ssn (Classified String PII)})
(service Logger
  (: info (-> (Classified String Internal) (Effect Unit [] []))))
(: leak-ssn (-> Nurse (Effect Unit [] [Logger.info])))
(define leak-ssn [nurse]
  (Logger.info nurse.ssn))
