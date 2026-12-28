; Sound checker: ACCEPT — linear token is consumed exactly once.
(type :linear Token (Tagged (Tok Int)))
(: use-token (-> Token Int))
(define use-token [t] (match t (Tok n) n))
(: good (-> Token Int))
(define good [tok] (use-token tok))
(good (Tok 7))
