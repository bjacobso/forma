; Sound checker: ACCEPT — updating a Public Ref via ref-update and logging to Public while updating a separate PII Ref for a PII sink is sound.
(lattice Sensitivity [Public < Internal < PII])
(type Nurse {:name (Classified String Public) :ssn (Classified String PII)})
(service Sinks
  (: log-public (-> (Classified String Public) (Effect Unit [] [])))
  (: audit-pii (-> (Classified String PII) (Effect Unit [] []))))
(: track-refs (-> Nurse (Effect Unit [] [Sinks.log-public Sinks.audit-pii])))
(define track-refs [nurse]
  (do! [pub-ref (ref-make nurse.name)
        pii-ref (ref-make "")
        _ (ref-update pub-ref (fn [cur] (str cur "-ok")))
        _ (ref-set pii-ref nurse.ssn)
        pub-val (ref-get pub-ref)
        pii-val (ref-get pii-ref)]
    (do! [_ (Sinks.log-public pub-val)]
      (Sinks.audit-pii pii-val))))
