; Sound checker: REJECT (flow/level-violation) — branching on PII and logging constants leaks the condition implicitly.
(lattice Sensitivity [Public < Internal < PII])
(type Nurse {:name (Classified String Public) :ssn (Classified String PII)})
(service Logger
  (: info (-> (Classified String Internal) (Effect Unit [] []))))
(: f (-> Nurse (Effect Unit [] [Logger.info])))
(define f [nurse]
  (if (= nurse.ssn "000-00-0000") (Logger.info "match") (Logger.info "no-match")))
