;; Conditions must be Bool; Forma does not use JavaScript truthiness.
(signature label (-> Int (Effect String [] [])))
(define label [count]
  (if count
    (succeed "some")
    (succeed "none")))
