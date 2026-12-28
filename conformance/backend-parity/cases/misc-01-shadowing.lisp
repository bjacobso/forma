; Sequential `let` bindings shadow parameters and earlier bindings.
(: f (-> Int Int))
(define f [x] (let [x (+ x 1) x (* x 10)] x))
(: main (Effect Int [] []))
(define main (let [y (f 1) y (+ y (f y))] y))
