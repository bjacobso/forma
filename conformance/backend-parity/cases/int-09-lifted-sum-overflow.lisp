; Direct-style lifted Int `sum` builtin still checks the safe integer range.
(service S
  (: items (-> Int (Effect (List Int) [] []))))
(layer L :provides S
  (define items [n] [n 1]))
(: total (-> Int (Effect Int [] [S.items])))
(define total [n] (sum (S.items n)))
(: main (Effect Int [] []))
(define main (provide (total 9007199254740991) L))
