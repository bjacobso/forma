; Sound checker: REJECT (linear/already-consumed) — linear token is consumed twice in the same scope.
(type :linear Token (Tagged (Tok Int)))
(: use-token (-> Token Int))
(define use-token [t] (match t (Tok n) n))
(: bad (-> Token Int))
(define bad [tok] (+ (use-token tok) (use-token tok)))
