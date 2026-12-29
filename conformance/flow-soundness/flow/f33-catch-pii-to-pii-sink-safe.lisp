; Sound checker: ACCEPT — PII recovered from catch or result may flow to a PII-level sink while Ok Public flows to a Public sink.
(lattice Sensitivity [Public < Internal < PII])
(type Nurse {:name (Classified String Public) :ssn (Classified String PII)})
(error Boom {:detail String})
(service Sinks
  (: log-public (-> (Classified String Public) (Effect Unit [] [])))
  (: audit-pii (-> (Classified String PII) (Effect Unit [] []))))
(: risky (-> Nurse (Effect (Classified String Public) [Boom] [])))
(define risky [nurse]
  (if (= nurse.name "")
    (fail (Boom {:detail nurse.ssn}))
    (succeed nurse.name)))
(: handle-catch (-> Nurse (Effect Unit [] [Sinks.log-public Sinks.audit-pii])))
(define handle-catch [nurse]
  (catch (do! [n (risky nurse)]
           (Sinks.log-public n))
    (Boom e) (Sinks.audit-pii e.detail)))
(: handle-result (-> Nurse (Effect Unit [] [Sinks.log-public Sinks.audit-pii])))
(define handle-result [nurse]
  (do! [r (result (risky nurse))]
    (match r
      (Ok n) (Sinks.log-public n)
      (Err e) (Sinks.audit-pii e.detail))))
