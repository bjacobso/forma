; Mapping an anonymous function over a list and counting the result.
(: main (Effect Int [] []))
(define main (count (map (fn [x] (+ x 1)) [1 2 3])))
