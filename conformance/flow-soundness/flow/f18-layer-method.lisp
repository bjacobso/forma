; Sound checker: REJECT — a layer method implementing a service parameter classified PII must not log that parameter to a Public sink.
(lattice Sensitivity [Public < Internal < PII])
(service Logger
  (: info (-> (Classified String Public) (Effect Unit [] []))))
(service Vault
  (: store (-> (Classified String PII) (Effect Unit [] []))))
(layer VaultLive :provides Vault
  (define store [secret] (Logger.info secret)))
