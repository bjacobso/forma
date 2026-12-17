(type Details {:vendor (Optional String)})
(: valid? (-> Details Bool)) (define valid? [d] true)
(valid? {:vendor 42})
