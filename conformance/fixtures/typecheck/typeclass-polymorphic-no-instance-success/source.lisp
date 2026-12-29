(typeclass (Show a) (: show (-> a String)))
(define show-value [x] (show x))
(define show-pair [x y] (str (show-value x) ", " (show-value y)))
nil
