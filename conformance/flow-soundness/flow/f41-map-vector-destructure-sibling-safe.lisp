; Sound checker: ACCEPT — mapping a pure helper over a vector containing a Public and a PII element and destructuring only the Public element is sound.
(lattice Sensitivity [Public < Internal < PII])
(: pub (Classified String Public))
(define pub "hello")
(: ssn (Classified String PII))
(define ssn "000-00-0000")
(: publish (-> (Classified String Public) String))
(define publish [s] s)
(let [[a b] (map (fn [s] (str "tag:" s)) [pub ssn])]
  (publish a))
