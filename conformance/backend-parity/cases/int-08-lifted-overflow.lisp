; Direct-style lifted Int arithmetic still checks the safe integer range.
(service S
  (: get (-> Int (Effect Int [] []))))
(layer L :provides S
  (define get [n] n))
(: f (-> Int (Effect Int [] [S.get])))
(define f [x] (+ x (S.get 1)))
(: main (Effect Int [] []))
(define main (provide (f 9007199254740991) L))
