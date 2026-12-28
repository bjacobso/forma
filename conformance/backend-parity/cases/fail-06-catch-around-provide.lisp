; Error recovery with `catch` around a `provide` boundary.
(error Missing {:id Int})
(service Stock
  (: available (-> Int (Effect Bool [Missing] []))))
(: can-ship (-> Int (Effect Bool [Missing] [Stock.available])))
(define can-ship [id] (if (< id 0) false (Stock.available id)))
(layer Warehouse :provides Stock
  (define available [id] (if (= id 0) (fail (Missing {:id id})) (= id 1))))
(: report (-> Int (Effect String [Missing] [Stock.available])))
(define report [id] (str "shipped " (can-ship id)))
(: main (Effect String [] []))
(define main (catch (provide (report 0) Warehouse) (Missing e) (str "missing " (get e :id))))
