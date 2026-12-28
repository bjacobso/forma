; Sound checker: REJECT — polymorphic higher-order combinator twice invokes use-token on the same linear token twice.
(type :linear Token (Tagged (Tok Int)))
(: use-token (-> Token Int))
(define use-token [t] (match t (Tok n) n))
(: twice (-> (-> a Int) a Int))
(define twice [f x] (+ (f x) (f x)))
(: bad (-> Token Int))
(define bad [tok] (twice use-token tok))
(bad (Tok 7))
