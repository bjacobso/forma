; Sound checker: ACCEPT — a failure raised only in a Public branch keeps the catch handler Public even when the success branch uses PII.
(lattice Sensitivity [Public < Internal < PII])
(type Nurse {:name (Classified String Public) :ssn (Classified String PII)})
(error Boom {:detail String})
(service Logger
  (: info (-> (Classified String Public) (Effect Unit [] []))))
(: check-both (-> Nurse (Effect String [Boom] [])))
(define check-both [nurse]
  (if (= nurse.name "")
    (fail (Boom {:detail "missing-name"}))
    (succeed (if (= nurse.ssn "000-00-0000") "hit" "miss"))))
(: handle-public-err (-> Nurse (Effect String [] [Logger.info])))
(define handle-public-err [nurse]
  (catch (check-both nurse)
    (Boom e) (do! [_ (Logger.info e.detail)]
               (succeed "recovered"))))
