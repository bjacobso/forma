; Sound checker: REJECT — passing a Bool computed from PII to an annotated helper that branches to pick a Public log line leaks implicitly.
(lattice Sensitivity [Public < Internal < PII])
(type Nurse {:name (Classified String Public) :ssn (Classified String PII)})
(service Logger
  (: info (-> (Classified String Public) (Effect Unit [] []))))
(: notify (-> Bool (Effect Unit [] [Logger.info])))
(define notify [flag]
  (if flag (Logger.info "ssn matched") (Logger.info "ssn did not match")))
(: leak (-> Nurse (Effect Unit [] [Logger.info])))
(define leak [nurse]
  (notify (= nurse.ssn "000-00-0000")))
