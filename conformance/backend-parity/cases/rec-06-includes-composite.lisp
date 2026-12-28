; List `includes?` compares composite record elements structurally.
(type Point {:x Int :y Int})
(: mk (-> Int Point))
(define mk [n] {:x n :y 2})
(: main (Effect Bool [] []))
(define main (includes? [(mk 1) (mk 2)] (assoc (mk 0) :x 1)))
