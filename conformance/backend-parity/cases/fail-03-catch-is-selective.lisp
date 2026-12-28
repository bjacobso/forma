; A `catch` handler for one error tag lets another tag propagate.
(error Missing {:id Int})
(error Denied {:who String})
(: find (-> Int (Effect Int [Missing Denied] [])))
(define find [id] (if (< id 0) (fail (Missing {:id id})) (if (= id 0) (fail (Denied {:who "root"})) id)))
(: main (Effect Int [Denied] []))
(define main (catch (find 0) (Missing e) 1))
