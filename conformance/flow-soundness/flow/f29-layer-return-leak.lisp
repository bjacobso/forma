; Sound checker: REJECT — a layer method returning a PII value where the service signature declares a Public return leaks PII.
(lattice Sensitivity [Public < Internal < PII])
(service Directory
  (: get-label (-> (Classified String PII) (Effect (Classified String Public) [] []))))
(layer DirectoryLive :provides Directory
  (define get-label [secret] (succeed secret)))
