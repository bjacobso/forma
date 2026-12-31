; Sound checker: ACCEPT — list operations (conj, concat, reverse, rest, first) and assoc preserve record field separation so Public fields stay Public.
(lattice Sensitivity [Public < Internal < PII])
(: ssn (Classified String PII))
(define ssn "000-00-0000")
(: publish (-> (Classified String Public) String))
(define publish [s] s)
(: audit-pii (-> (Classified String PII) String))
(define audit-pii [s] s)
(let [r1 {:label "alpha" :ssn ssn}
      r2 {:label "beta" :ssn ssn}
      items (reverse (rest (concat [r1] (conj [r1] r2))))
      picked (assoc (first items) :label "gamma")]
  (str (publish picked.label) (audit-pii picked.ssn)))
