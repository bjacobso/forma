; Structural equality on records containing `NaN` follows IEEE `NaN != NaN`.
(type Box {:v Float})
(: f (-> Float Float))
(define f [x] x)
(: main (Effect Bool [] []))
(define main (= {:v (sqrt (f -1.0))} {:v (sqrt (f -1.0))}))
