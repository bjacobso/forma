;; Service arguments and record fields are checked against their schemas.
(type Order {:id String
 :quantity Int})

(service Orders
  (signature place (-> Order (Effect String [] [])))
  (signature cancel (-> String (Effect Unit [] []))))

(signature place-and-cancel (-> Int (Effect Unit [] [Orders])))
(define place-and-cancel [quantity]
  (do! [id (Orders.place {:id "o-1" :quantity "three"})]
    (Orders.cancel quantity)))
