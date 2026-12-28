; `Option` field updated in a record via `assoc`.
(type Slot {:label String :value (Option Int)})
(: fill (-> Slot Int Slot))
(define fill [slot n] (assoc slot :value (Some n)))
(: main (Effect Slot [] []))
(define main (fill {:label "a" :value None} 3))
