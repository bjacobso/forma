(type (Kept a) (Omit {:value a :unused Bool} [:unused]))
(signature read (-> (Kept a) a))
(define read [record] record.value)
(let [_ (read {:value true})] (read {:value "ok"}))
