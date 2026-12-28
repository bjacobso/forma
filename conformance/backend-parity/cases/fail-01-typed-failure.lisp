; A typed failure reaches the caller with its tag and payload.
(error Missing {:id Int :why String})
(: find (-> Int (Effect Int [Missing] [])))
(define find [id] (if (< id 0) (fail (Missing {:id id :why "negative"})) id))
(: main (Effect Int [Missing] []))
(define main (find -3))
