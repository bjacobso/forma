; A callee updating its record argument does not mutate the caller's value.
(type Point {:x Int :y Int})
(: bump (-> Point Point))
(define bump [p] (assoc p :y (+ (get p :y) 100)))
(: main (Effect Int [] []))
(define main
  (let [p {:x 1 :y 2}
        q (bump p)]
    (+ (get p :y) (get q :y))))
