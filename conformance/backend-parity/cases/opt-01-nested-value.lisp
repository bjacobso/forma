; Nested Option preserves `(Some None)` distinctly from `None`.
(: wrap (-> Int (Option (Option Int))))
(define wrap [n] (if (= n 0) None (if (= n 1) (Some None) (Some (Some n)))))
(: main (Effect (Option (Option Int)) [] []))
(define main (wrap 1))
