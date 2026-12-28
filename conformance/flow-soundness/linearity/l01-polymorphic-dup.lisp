; Sound checker: REJECT — polymorphic dup instantiates an unrestricted type variable at linear Token and duplicates the token.
(type :linear Token (Tagged (Tok Int)))
(: use-token (-> Token Int))
(define use-token [t] (match t (Tok n) n))
(: dup (-> a (List a)))
(define dup [x] [x x])
(: bad (-> Token Int))
(define bad [tok] (reduce + 0 (map use-token (dup tok))))
(bad (Tok 7))
