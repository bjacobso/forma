; Sound checker: REJECT — a top-level linear binding is consumed twice.
(type :linear Token (Tagged (Tok Int)))
(: use-token (-> Token Int))
(define use-token [t] (match t (Tok n) n))
(: tok Token)
(define tok (Tok 7))
(+ (use-token tok) (use-token tok))
