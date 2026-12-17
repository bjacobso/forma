(type Details {:name String :vendor (Optional String)})
(: valid? (-> Details Bool)) (define valid? [d] true)
(valid? {})
