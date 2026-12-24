(error Missing {:id Int})

(service Stock
  (signature available (-> Int (Effect Bool [Missing] []))))

(signature can-ship (-> Int (Effect Bool [Missing] [Stock.available])))
(define can-ship [id]
  (if (< id 0) false (Stock.available id)))

(layer Warehouse :provides Stock
  (define available [id]
    (if (= id 0) (fail (Missing {:id id})) (= id 1))))
