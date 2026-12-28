; `assoc` returns an updated copy without mutating the original record.
(type Point {:x Int :y Int})
(: main (Effect Int [] []))
(define main
  (let [p {:x 1 :y 2}
        q (assoc p :x 5)]
    (+ (* 10 (get p :x)) (get q :x))))
