(type Tier (Union "standard" "express"))

(signature free-shipping? (-> Int Tier Bool))
(define free-shipping? [subtotal-cents tier]
  (if (= tier "standard")
    (>= subtotal-cents 5000)
    false))

(export Tier free-shipping?)
