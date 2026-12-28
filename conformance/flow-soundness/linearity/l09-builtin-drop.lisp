; Sound checker: REJECT — polymorphic builtin count inspects only list length and drops the linear token element.
(type :linear Token (Tagged (Tok Int)))
(: bad (-> Token Int))
(define bad [tok] (count [tok]))
(bad (Tok 7))
