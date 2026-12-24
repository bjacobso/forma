(type Details {:name String :vendor (Optional String)})
(signature valid? (-> Details Bool)) (define valid? [d] true)
(valid? {})
