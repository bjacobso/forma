; `str` and `to-string` formatting on negative Int, Bool, and zero.
(: id (-> Int Int))
(define id [x] x)
(: main (Effect String [] []))
(define main (str "n=" (id -5) " ok=" (= (id 1) 1) " " (to-string (id 0))))
