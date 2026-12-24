(import "forma:kernel" [and not])
(export accepted?)
(signature accepted? (-> Int Bool))
(define accepted? [value] (and (> value 0) (not (= value 7))))
