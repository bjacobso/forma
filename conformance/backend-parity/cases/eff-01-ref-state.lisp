; Mutable `Ref` creation, update, and read inside `do!`.
(: main (Effect Int [] []))
(define main (do! [r (ref-make 0) _ (ref-update r (fn [n] (+ n 1)))] (ref-get r)))
