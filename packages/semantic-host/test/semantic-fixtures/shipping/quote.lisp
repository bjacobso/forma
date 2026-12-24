(import "./rules.lisp" [Tier free-shipping?])

(type ShippingQuote
  {:free-shipping Bool
   :shipping-cents Int
   :total-cents Int})

(signature quote-shipping (-> Int Tier ShippingQuote))
(define quote-shipping [subtotal-cents tier]
  (let [free (free-shipping? subtotal-cents tier)
        fee (if free 0 (if (= tier "express") 1500 500))]
    {:free-shipping free
     :shipping-cents fee
     :total-cents (+ subtotal-cents fee)}))

(export Tier ShippingQuote quote-shipping)
