(import "./ids.lisp" [Customer])
(export Console log)
(service Console
  (signature print (-> String (Effect Unit))))
(signature log (-> Customer (Effect String [] [Console.print])))
(define log [customer]
  (do! [_ (Console.print customer.name)]
    (succeed customer.name)))
