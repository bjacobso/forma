; Sound checker: REJECT — conditionally writing a constant to a mutable Ref under a PII branch taints subsequent reads via write-site pc.
(lattice Sensitivity [Public < Internal < PII])
(type Nurse {:name (Classified String Public) :ssn (Classified String PII)})
(service Logger
  (: info (-> (Classified String Public) (Effect Unit [] []))))
(: leak (-> Nurse (Effect Unit [] [Logger.info])))
(define leak [nurse]
  (do! [cell (ref-make "init")
        _ (if (= nurse.ssn "000-00-0000")
            (ref-set cell "matched")
            (succeed nil))
        v (ref-get cell)]
    (Logger.info v)))
