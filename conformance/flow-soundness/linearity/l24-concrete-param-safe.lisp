; Sound checker: ACCEPT — passing unrestricted values to Unknown while keeping linear Token at its concrete type is sound.
(type :linear Token (Tagged (Tok Int)))
(: use-token (-> Token Int))
(define use-token [t] (match t (Tok n) n))
(: accept-any (-> Unknown Int))
(define accept-any [u] 0)
(: good (-> Token Int))
(define good [tok] (+ (use-token tok) (accept-any 42)))
(good (Tok 7))
