; Sound checker: ACCEPT — extracting the Public record at index 0 via nth from a list whose sibling element holds PII does not leak PII.
(lattice Sensitivity [Public < Internal < PII])
(: ssn (Classified String PII))
(define ssn "000-00-0000")
(: show (-> {:label (Classified String Public)} String))
(define show [card] card.label)
(let [cards [{:label "public"} {:label ssn}]]
  (show (nth cards 0)))
