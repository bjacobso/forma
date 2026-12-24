;; A map literal cannot repeat a key.
(signature weights (Map String Int))
(define weights {"a" 2 "a" 3})
