(entity Employee {:active (Optional Bool)
    :name (Optional String)})

(seed Employee "emp:active" {:active true
  :name "Alice"})
