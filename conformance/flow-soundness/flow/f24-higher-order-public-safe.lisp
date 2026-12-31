; Sound checker: ACCEPT — passing a Public value through an annotated higher-order helper and map closure to a Public sink is sound.
(lattice Sensitivity [Public < Internal < PII])
(: label (Classified String Public))
(define label "ok")
(: publish (-> (Classified String Public) String))
(define publish [s] s)
(: apply-fn (-> (-> String String) String String))
(define apply-fn [f x] (f x))
(map (fn [x] (publish x)) [(apply-fn (fn [s] s) label)])
