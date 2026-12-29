; Sound checker: ACCEPT — a top-level linear binding consumed exactly once satisfies linearity.
(type :linear Token (Tagged (Tok Int)))
(: use-token (-> Token Int))
(define use-token [t] (match t (Tok n) n))
(define tok (Tok 7))
(use-token tok)
