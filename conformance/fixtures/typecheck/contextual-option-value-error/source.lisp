(type Details {:vendor (Optional String)})
(signature valid? (-> Details Bool)) (define valid? [d] true)
(valid? {:vendor 42})
