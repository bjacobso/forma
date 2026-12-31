; Sound checker: ACCEPT — map, filter, reduce, and for-each extracting and processing only the Public field of records containing PII is sound.
(lattice Sensitivity [Public < Internal < PII])
(type Nurse {:name (Classified String Public) :ssn (Classified String PII)})
(service Logger
  (: info (-> (Classified String Public) (Effect Unit [] []))))
(: log-names (-> Nurse Nurse (Effect Unit [] [Logger.info])))
(define log-names [n1 n2]
  (let [nurses [n1 n2]
        names (map (fn [n] n.name) nurses)
        non-empty (filter (fn [s] (!= s "")) names)
        summary (reduce (fn [acc s] (str acc "," s)) "" non-empty)]
    (do! [_ (Logger.info summary)
          _ (for-each non-empty (fn [s] (Logger.info s)))]
      (succeed nil))))
