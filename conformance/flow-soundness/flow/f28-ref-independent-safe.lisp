; Sound checker: ACCEPT — writing PII to one Ref cell does not taint a separate Public Ref cell logged to a Public sink.
(lattice Sensitivity [Public < Internal < PII])
(type Nurse {:name (Classified String Public) :ssn (Classified String PII)})
(service Logger
  (: info (-> (Classified String Public) (Effect Unit [] []))))
(: safe-refs (-> Nurse (Effect Unit [] [Logger.info])))
(define safe-refs [nurse]
  (do! [pub-cell (ref-make nurse.name)
        pii-cell (ref-make "")
        _ (ref-set pii-cell nurse.ssn)
        v (ref-get pub-cell)]
    (Logger.info v)))
