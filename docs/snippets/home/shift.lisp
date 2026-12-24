(type Shift {:hours Int :approved Bool})

(signature payable-hours (-> Shift Int))
(define payable-hours [shift]
  (if (get shift :approved)
    (get shift :hours)
    0))
