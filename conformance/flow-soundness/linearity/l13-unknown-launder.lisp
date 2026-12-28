; Sound checker: REJECT — laundering a linear token through Unknown strips linearity and allows double consumption.
(type :linear Token (Tagged (Tok Int)))
(: use-token (-> Token Int))
(define use-token [t] (match t (Tok n) n))
(: as-any (-> Token Unknown))
(define as-any [t] t)
(: bad (-> Token Int))
(define bad [tok]
  (let [u (as-any tok)]
    (+ (use-token u) (use-token u))))
(bad (Tok 7))
