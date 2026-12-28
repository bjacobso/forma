; Sound checker: REJECT — branching on PII inside an annotated helper with an unlabelled return still taints the value sent to a Public sink.
(lattice Sensitivity [Public < Internal < PII])
(: ssn (Classified String PII))
(define ssn "000-00-0000")
(: publish (-> (Classified String Public) String))
(define publish [s] s)
(: guess (-> Int String))
(define guess [n]
  (if (= ssn "000-00-0000") "ssn-is-000-00-0000" "ssn-is-other"))
(publish (guess 0))
