; Sound checker: REJECT — passing an affine capability into an Unknown parameter strips its qualifier and is rejected.
(type :affine SoftTok (Tagged (STok Int)))
(: accept-any (-> Unknown Int))
(define accept-any [u] 0)
(: bad (-> SoftTok Int))
(define bad [tok] (accept-any tok))
(bad (STok 7))
