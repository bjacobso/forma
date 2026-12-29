; Builtin spelling aliases (`upper`/`upcase`, `lower`/`downcase`, `contains?`/`includes?`) agree across Effect interpreter and Effect TypeScript.
(type Point {:x Int :y Int})
(: mk (-> Int Point))
(define mk [n] {:x n :y 2})
(: main (Effect
  {:u1 String :u2 String :u3 (List String)
   :l1 String :l2 String :l3 (List String)
   :cs Bool :is Bool
   :cl Bool :il Bool
   :cn Bool :in Bool
   :cr Bool :ir Bool
   :cm Bool :im Bool :cm-miss Bool :cm-proto Bool
   :joined String :sum-i Int :sum-f Float}
  [] []))
(define main
  (let [m (: {"a" 1} (Map String Int))]
    (succeed
      {:u1 (upper "straße 😀")
       :u2 (upcase "straße 😀")
       :u3 (map upper ["a" "b"])
       :l1 (lower "STRASSE 😀")
       :l2 (downcase "STRASSE 😀")
       :l3 (map lower ["A" "B"])
       :cs (contains? "a😀b" "😀")
       :is (includes? "a😀b" "😀")
       :cl (contains? [(mk 1) (mk 2)] (assoc (mk 0) :x 1))
       :il (includes? [(mk 1) (mk 2)] (assoc (mk 0) :x 1))
       :cn (contains? [(sqrt -1.0)] (sqrt -1.0))
       :in (includes? [(sqrt -1.0)] (sqrt -1.0))
       :cr (contains? {:a 1 :b 2} :a)
       :ir (includes? {:a 1 :b 2} :a)
       :cm (contains? m "a")
       :im (includes? m "a")
       :cm-miss (contains? m "b")
       :cm-proto (contains? m "toString")
       :joined (join ["a" "😀" "b"] "-")
       :sum-i (sum [1 2 3])
       :sum-f (sum [1.5 2.25])})))
