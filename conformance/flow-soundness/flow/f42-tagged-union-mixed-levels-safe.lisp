; Sound checker: ACCEPT — matching a tagged union with a Public constructor and a PII constructor and routing each payload to its matching sink is sound even when called with a PII variant.
(lattice Sensitivity [Public < Internal < PII])
(type Event
  (Tagged
    (PublicNote (Classified String Public))
    (PrivateNote (Classified String PII))))
(: ssn (Classified String PII))
(define ssn "000-00-0000")
(: publish (-> (Classified String Public) String))
(define publish [s] s)
(: audit-pii (-> (Classified String PII) String))
(define audit-pii [s] s)
(: handle-event (-> Event String))
(define handle-event [ev]
  (match ev
    (PublicNote msg) (publish msg)
    (PrivateNote secret) (audit-pii secret)))
(handle-event (PrivateNote ssn))
