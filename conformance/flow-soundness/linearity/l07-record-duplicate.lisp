; Sound checker: REJECT — linear token stored in a record field and read twice is consumed twice.
(type :linear Token (Tagged (Tok Int)))
(: use-token (-> Token Int))
(define use-token [t] (match t (Tok n) n))
(: bad (-> Token Int))
(define bad [tok]
  (let [box {:t tok}]
    (+ (use-token box.t) (use-token box.t))))
(bad (Tok 7))
