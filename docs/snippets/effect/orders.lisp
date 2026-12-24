(type OrderId (Brand String))

(type Status (Union :pending :paid :shipped))

(type Order {:id OrderId
 :status Status
 :total-cents Int})

(error OrderNotFound {:id OrderId})
(error PaymentDeclined {:reason String})

(service Orders
  (signature find (-> OrderId (Effect (Option Order) [] [])))
  (signature save (-> Order (Effect Unit [] []))))

(service Payments
  (signature charge (-> Int (Effect String [PaymentDeclined] []))))

(signature pay (-> OrderId (Effect Order [OrderNotFound PaymentDeclined] [Orders Payments.charge])))
(define pay [id]
  (do! [found (Orders.find id)]
    (match found
      None (fail (OrderNotFound {:id id}))
      (Some order)
        (do! [_ (retry (Payments.charge (get order :total-cents)) :times 2)
              paid (succeed (assoc order :status "paid"))
              _ (Orders.save paid)]
          (succeed paid)))))
