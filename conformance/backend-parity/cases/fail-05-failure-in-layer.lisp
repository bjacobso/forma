; A typed failure raised inside a provided layer propagates to the caller.
(error Missing {:id Int})
(service Stock
  (: available (-> Int (Effect Bool [Missing] []))))
(: can-ship (-> Int (Effect Bool [Missing] [Stock.available])))
(define can-ship [id] (if (< id 0) false (Stock.available id)))
(layer Warehouse :provides Stock
  (define available [id] (if (= id 0) (fail (Missing {:id id})) (= id 1))))
(: main (Effect Bool [Missing] []))
(define main (provide (can-ship 0) Warehouse))
