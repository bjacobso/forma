; On the success path, `catch` passes the value through without running the handler.
(error Missing {:id Int})
(: find (-> Int (Effect Int [Missing] [])))
(define find [id] (if (< id 0) (fail (Missing {:id id})) id))
(: main (Effect Int [] []))
(define main (+ 1 (catch (find 41) (Missing e) 0)))
