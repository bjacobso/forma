; A caught failure yields the handler's value and exposes its payload.
(error Missing {:id Int})
(: find (-> Int (Effect Int [Missing] [])))
(define find [id] (if (< id 0) (fail (Missing {:id id})) id))
(: main (Effect Int [] []))
(define main (catch (find -3) (Missing e) (+ (get e :id) 45)))
