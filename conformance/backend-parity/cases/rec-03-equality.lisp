; Structural equality of two separately constructed records with equal fields.
(type Point {:x Int :y Int})
(: mk (-> Int Point))
(define mk [n] {:x n :y 2})
(: main (Effect Bool [] []))
(define main (= (mk 1) (assoc (mk 0) :x 1)))
