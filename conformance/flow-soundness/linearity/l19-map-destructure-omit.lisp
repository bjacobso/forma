; Sound checker: REJECT — map destructuring that omits a linear record field drops the omitted linear token.
(type :linear Token (Tagged (Tok Int)))
(: use-token (-> Token Int))
(define use-token [t] (match t (Tok n) n))
(: bad (-> Token Token Int))
(define bad [t1 t2]
  (let [{:keys [a]} {:a t1 :b t2}]
    (use-token a)))
(bad (Tok 7) (Tok 8))
