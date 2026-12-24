;; Values TypeScript or Effect cannot represent faithfully.
(signature huge Float)
(define huge 1e400)

;; Unsafe Int literals are rejected by the reader (numeric-types.test.ts).


(signature weights (Map String Int))
(define weights {"__proto__" 1 "a" 2 "b" 3})

(signature seen (Map String Unit))
(define seen {"a" nil})

(error Broken {:_tag String})
