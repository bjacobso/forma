; Structural equality of two separately constructed `Option` values.
(: box (-> Int (Option Int)))
(define box [n] (Some n))
(: main (Effect Bool [] []))
(define main (= (box 1) (box 1)))
