(defn approval [cents meal self]
  (cond
    self 9
    (> cents 250000) 3
    (if meal (>= cents 10000) (> cents 50000)) 1
    :else 0))
