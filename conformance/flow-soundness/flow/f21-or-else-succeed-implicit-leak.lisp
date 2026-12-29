; Sound checker: REJECT — implicit flow through a PII-guarded failure recovered with or-else-succeed must not pass a Public sink.
(lattice Sensitivity [Public < Internal < PII])
(type Nurse {:name (Classified String Public) :ssn (Classified String PII)})
(error Boom {:detail String})
(service Logger
  (: info (-> (Classified String Public) (Effect Unit [] []))))
(: probe (-> Nurse (Effect String [Boom] [])))
(define probe [nurse]
  (if (= nurse.ssn "000-00-0000")
    (fail (Boom {:detail "hit"}))
    (succeed "ok")))
(: leak (-> Nurse (Effect Unit [] [Logger.info])))
(define leak [nurse]
  (do! [msg (or-else-succeed (probe nurse) "fallback")]
    (Logger.info msg)))
