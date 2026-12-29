; Sound checker: ACCEPT — diamond lattice joins PII and Financial at Secret and allows flowing to a Secret sink while Public flows to Public.
(lattice Domain [Public < Internal Internal < PII Internal < Financial PII < Secret Financial < Secret])
(service Sinks
  (: write-secret (-> (Classified String Secret) (Effect Unit [] [])))
  (: write-public (-> (Classified String Public) (Effect Unit [] []))))
(: ssn (Classified String PII))
(define ssn "000-00-0000")
(: acct (Classified String Financial))
(define acct "acct-42")
(: label (Classified String Public))
(define label "summary")
(: route (-> Bool (Effect Unit [] [Sinks.write-secret Sinks.write-public])))
(define route [flag]
  (do! [_ (Sinks.write-secret (if flag ssn acct))]
    (Sinks.write-public label)))
