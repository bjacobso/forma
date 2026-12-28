; Tagged union construction and exhaustive match.
(type Status (Tagged (Ready {:message String}) Empty))
(: label (-> Status String))
(define label [status]
  (match status
    (Status.Ready payload) payload.message
    Status.Empty "waiting"))
(: main (Effect String [] []))
(define main (label (Status.Ready {:message "ready"})))
