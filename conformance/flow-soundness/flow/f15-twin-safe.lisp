; Sound checker: ACCEPT — destructuring a vector containing PII and publishing only the distinct public element does not leak PII.
(lattice Sensitivity [Public < Internal < PII])
(: ssn (Classified String PII))
(define ssn "000-00-0000")
(: publish (-> (Classified String Public) String))
(define publish [s] s)
(let [[a b] [ssn "public"]]
  (publish b))
