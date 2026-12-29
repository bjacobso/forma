; `empty?` checks whether records and typed Maps have zero entries.
(type Pair {:a Int :b Int})
(: mk (-> Int Pair))
(define mk [n] {:a n :b (+ n 1)})
(: main (Effect {:empty-rec Bool :nonempty-rec Bool :named Bool :empty-map Bool :nonempty-map Bool :empty-str Bool :nonempty-str Bool} [] []))
(define main
  (succeed
    {:empty-rec (empty? {})
     :nonempty-rec (empty? {:a 1})
     :named (empty? (mk 1))
     :empty-map (empty? (: {} (Map String Int)))
     :nonempty-map (empty? (: {"a" 1} (Map String Int)))
     :empty-str (empty? "")
     :nonempty-str (empty? "a")}))
