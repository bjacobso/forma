; Exhaustive `match` through two levels of `Option`.
(: wrap (-> Int (Option (Option Int))))
(define wrap [n] (if (= n 0) None (if (= n 1) (Some None) (Some (Some n)))))
(: depth (-> (Option (Option Int)) Int))
(define depth [o]
  (match o
    (Some inner) (match inner (Some v) (+ 2 v) None 1)
    None 0))
(: main (Effect Int [] []))
(define main (+ (* 100 (depth (wrap 0))) (* 10 (depth (wrap 1))) (depth (wrap 5))))
