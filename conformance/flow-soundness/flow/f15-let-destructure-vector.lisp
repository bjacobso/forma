; Sound checker: REJECT — destructuring a vector containing PII and publishing the PII element leaks to a Public sink.
(lattice Sensitivity [Public < Internal < PII])
(: ssn (Classified String PII))
(define ssn "000-00-0000")
(: publish (-> (Classified String Public) String))
(define publish [s] s)
(let [[a b] [ssn "public"]]
  (publish a))
