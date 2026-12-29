; `count` returns the entry count for records and typed Maps as well as lists and strings.
(type Pair {:a Int :b Int})
(: mk (-> Int Pair))
(define mk [n] {:a n :b (+ n 1)})
(: main (Effect {:rec Int :empty-rec Int :named Int :map Int :empty-map Int} [] []))
(define main
  (succeed
    {:rec (count {:a 1 :b 2})
     :empty-rec (count {})
     :named (count (mk 1))
     :map (count (: {"a" 1 "b" 2 "c" 3} (Map String Int)))
     :empty-map (count (: {} (Map String Int)))}))
