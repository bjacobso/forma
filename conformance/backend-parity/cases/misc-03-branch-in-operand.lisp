; Conditionals and `let` bindings nested inside arithmetic operands.
(: pick (-> Int Int))
(define pick [n] (+ (if (> n 0) (let [d (* n 2)] (+ d 1)) (- n)) (if (= n 0) 100 0)))
(: main (Effect Int [] []))
(define main (+ (* 1000 (pick 3)) (+ (* 10 (pick -4)) (pick 0))))
