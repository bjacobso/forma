; Sound checker: REJECT — capturing a linear token inside a multi-shot closure allows consuming it twice.
(type :linear Token (Tagged (Tok Int)))
(: use-token (-> Token Int))
(define use-token [t] (match t (Tok n) n))
(: bad (-> Token Int))
(define bad [tok]
  (let [go (fn [u] (use-token tok))]
    (+ (go 0) (go 0))))
(bad (Tok 7))
