; Sound checker: REJECT — polymorphic forget ignores its argument and drops the linear token when instantiated at Token.
(type :linear Token (Tagged (Tok Int)))
(: forget (-> a Int))
(define forget [x] 0)
(: bad (-> Token Int))
(define bad [tok] (forget tok))
(bad (Tok 7))
