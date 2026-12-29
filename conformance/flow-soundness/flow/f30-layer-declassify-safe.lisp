; Sound checker: ACCEPT — a layer method that explicitly declassifies PII via Compliance.redact before returning Public is sound.
(lattice Sensitivity [Public < Internal < PII])
(service Compliance
  (: redact (-> (Classified String PII) (Effect (Classified String Public) [] []))))
(service Directory
  (: get-label (-> (Classified String PII) (Effect (Classified String Public) [] []))))
(layer DirectoryLive :provides Directory
  (define get-label [secret] (Compliance.redact secret)))
