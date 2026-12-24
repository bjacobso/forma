;; Mirrors conformance/operational-effects/program.lisp, the fixture both engines share.
(error ConsoleUnavailable {:message String})
(service Console (signature print (-> String (Effect Unit [ConsoleUnavailable] []))))
(signature always-fail (-> String (Effect Unit [ConsoleUnavailable] [])))
(define always-fail [message] (fail (ConsoleUnavailable {:message message})))
(signature recover (-> String (Effect Unit)))
(define
  recover
  [message]
  (catch (always-fail message) (ConsoleUnavailable error) (succeed nil)))
(signature log (-> String (Effect Unit [ConsoleUnavailable] [Console.print])))
(define log [message] (do! [_ (Console.print message)] (succeed nil)))
