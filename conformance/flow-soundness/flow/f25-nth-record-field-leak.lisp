; Sound checker: REJECT — extracting the PII record at index 1 via nth and passing it to a Public record sink leaks PII.
(lattice Sensitivity [Public < Internal < PII])
(: ssn (Classified String PII))
(define ssn "000-00-0000")
(: show (-> {:label (Classified String Public)} String))
(define show [card] card.label)
(let [cards [{:label "public"} {:label ssn}]]
  (show (nth cards 1)))
