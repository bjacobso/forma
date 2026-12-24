(export Receipt Declined Payments Audit checkout retry-free preview)
(type Receipt {:id String :total Int})
(error Declined {:id String})
(service Payments (signature charge (-> String Int (Effect Receipt [Declined]))))
(service Audit (signature record (-> String (Effect Unit))))
(signature preview (-> String Int Receipt))
(define preview [id total] {:id id :total (if (< total 0) 0 total)})
(signature checkout (-> String Int (Effect Receipt [Declined] [Payments.charge Audit.record])))
(define checkout [id total]
 (if (< total 0) (fail (Declined {:id id}))
  (do! [receipt (Payments.charge id total) _ (Audit.record receipt.id)]
   (succeed receipt))))
(signature retry-free (-> String Int (Effect Receipt [] [Payments.charge Audit.record])))
(define retry-free [id total]
 (catch (checkout id total) error (succeed {:id "declined" :total 0})))
