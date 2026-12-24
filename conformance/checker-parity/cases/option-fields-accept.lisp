;; Shared contract: Option fields accept Some, None, plain values, propagation,
;; and covariant Option<Int> -> Option<Float>.
(type Stage {:note (Optional String) :n Int})

(signature with-some Stage)
(define with-some {:note (Some "present") :n 1})

(signature with-none Stage)
(define with-none {:note None :n 2})

(signature with-plain Stage)
(define with-plain {:note "plain" :n 3})

(signature copy-stage (-> Stage Stage))
(define copy-stage [stage]
  {:note (get stage :note) :n 4})

(signature widen-option (-> (Option Int) (Option Float)))
(define widen-option [x] x)
