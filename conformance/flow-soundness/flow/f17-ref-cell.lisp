; Sound checker: REJECT — PII written into a mutable Ref cell, read back via ref-get, and logged to a Public sink leaks PII.
(lattice Sensitivity [Public < Internal < PII])
(type Nurse {:name (Classified String Public) :ssn (Classified String PII)})
(service Logger
  (: info (-> (Classified String Public) (Effect Unit [] []))))
(: leak (-> Nurse (Effect Unit [] [Logger.info])))
(define leak [nurse]
  (do! [cell (ref-make "")
        _ (ref-set cell nurse.ssn)
        v (ref-get cell)]
    (Logger.info v)))
