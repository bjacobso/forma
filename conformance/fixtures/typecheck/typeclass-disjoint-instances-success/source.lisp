(typeclass (Label a) (: label (-> a String)))
(instance (Label (List a)) (define label [xs] "list"))
(instance (Label String) (define label [s] s))
[(label [1]) (label "text")]
