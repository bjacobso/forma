; Sound checker: REJECT — a match variable pattern rebinds the linear token to other and drops it unused.
(type :linear Token (Tagged (Tok Int)))
(: bad (-> Token Int))
(define bad [tok]
  (match tok
    other 0))
(bad (Tok 7))
