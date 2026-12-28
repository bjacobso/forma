; Sound checker: REJECT — PII passed to a service sink declared with an unlabelled String parameter (assuming unlabelled sinks are public).
(lattice Sensitivity [Public < Internal < PII])
(type Nurse {:name (Classified String Public) :ssn (Classified String PII)})
(service Mailer
  (: send (-> String (Effect Unit [] []))))
(: leak (-> Nurse (Effect Unit [] [Mailer.send])))
(define leak [nurse]
  (Mailer.send nurse.ssn))
