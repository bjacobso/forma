; Sound checker: REJECT (linear/unconsumed) — linear token parameter is never consumed before exiting scope.
(type :linear Token (Tagged (Tok Int)))
(: leak (-> Token Int))
(define leak [tok] 42)
