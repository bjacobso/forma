(error ConsoleUnavailable {:message String})

(service Console
  (signature print (-> String (Effect Unit [ConsoleUnavailable] []))))

(signature log (-> String (Effect Unit [ConsoleUnavailable] [])))
(define log [message]
  (do! [_ (Console.print message)]
    (succeed nil)))
