; Sound checker: REJECT — passing a polymorphic duplicating helper as a callback to map duplicates the linear token.
(type :linear Token (Tagged (Tok Int)))
(: use-token (-> Token Int))
(define use-token [t] (match t (Tok n) n))
(: dup (-> a (List a)))
(define dup [x] [x x])
(: bad (-> Token (List (List Token))))
(define bad [tok] (map dup [tok]))
(bad (Tok 7))
