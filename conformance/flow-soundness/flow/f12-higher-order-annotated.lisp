; Sound checker: REJECT — passing the Public sink and PII to an annotated higher-order combinator applies publish directly to ssn.
(lattice Sensitivity [Public < Internal < PII])
(: ssn (Classified String PII))
(define ssn "000-00-0000")
(: publish (-> (Classified String Public) String))
(define publish [s] s)
(: apply-to (-> (-> String String) String String))
(define apply-to [f x] (f x))
(apply-to publish ssn)
