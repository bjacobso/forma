; Keyword literal union comparison and string conversion.
(type Role (Union :admin :member))
(: label (-> Role String))
(define label [r] (if (= r :admin) "A" "M"))
(: main (Effect String [] []))
(define main (str (label :admin) (label :member)))
