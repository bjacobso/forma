; Sound checker: ACCEPT — a layer with :setup bindings and a layer-local helper routing Public to Public and PII to PII is sound.
(lattice Sensitivity [Public < Internal < PII])
(service Sinks
  (: log-public (-> (Classified String Public) (Effect Unit [] [])))
  (: audit-pii (-> (Classified String PII) (Effect Unit [] []))))
(service Registry
  (: announce (-> (Classified String Public) (Effect Unit [] [Sinks.log-public])))
  (: record-secret (-> (Classified String PII) (Effect Unit [] [Sinks.audit-pii]))))
(: pub-prefix (Classified String Public))
(define pub-prefix "svc:")
(layer RegistryLive :provides Registry
  :setup [prefix (succeed pub-prefix)]
  (define tag [s] (str prefix s))
  (define announce [name] (Sinks.log-public (tag name)))
  (define record-secret [secret] (Sinks.audit-pii secret)))
