; Sound checker: ACCEPT — threading linear tokens through conj, concat, reverse, map, and reduce consumes each token once.
(type :linear Token (Tagged (Tok Int)))
(: use-token (-> Token Int))
(define use-token [t] (match t (Tok n) n))
(: pipeline (-> Token Token Int))
(define pipeline [t1 t2]
  (let [xs (reverse (concat [t1] (conj [] t2)))]
    (reduce + 0 (map use-token xs))))
(pipeline (Tok 10) (Tok 20))
