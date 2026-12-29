; Sound checker: ACCEPT — lattice upflow (Public -> Internal -> PII) through an annotated helper is always sound.
(lattice Sensitivity [Public < Internal < PII])
(service Logger
  (: info (-> (Classified String Internal) (Effect Unit [] [])))
  (: audit (-> (Classified String PII) (Effect Unit [] []))))
(: public-label (Classified String Public))
(define public-label "ward-3")
(: format-tag (-> (Classified String Public) (Classified String Internal)))
(define format-tag [s] s)
(: log-upflow (-> Unit (Effect Unit [] [Logger.info Logger.audit])))
(define log-upflow [_]
  (do! [_ (Logger.info (format-tag public-label))]
    (Logger.audit (format-tag public-label))))
