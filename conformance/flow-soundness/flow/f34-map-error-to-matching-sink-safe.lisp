; Sound checker: ACCEPT — mapping a Public error via map-error and logging the mapped error detail to a Public sink is sound.
(lattice Sensitivity [Public < Internal < PII])
(type Nurse {:name (Classified String Public) :ssn (Classified String PII)})
(error RawErr {:code String})
(error PublicErr {:msg String})
(service Logger
  (: info (-> (Classified String Public) (Effect Unit [] []))))
(: check-name (-> Nurse (Effect Unit [RawErr] [])))
(define check-name [nurse]
  (if (= nurse.name "")
    (fail (RawErr {:code "missing-name"}))
    (succeed nil)))
(: normalize-err (-> RawErr PublicErr))
(define normalize-err [e]
  (PublicErr {:msg e.code}))
(: report (-> Nurse (Effect Unit [] [Logger.info])))
(define report [nurse]
  (catch (map-error (check-name nurse) normalize-err)
    (PublicErr e) (Logger.info e.msg)))
