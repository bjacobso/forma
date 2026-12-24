;; Layer signatures and provide are checked against what layers really
;; provide and require.
(service Clock
  (signature now (Effect Int [] [])))
(service Greeter
  (signature greet (-> String (Effect String [] []))))

(layer GreeterLive :provides Greeter
  (define greet [name] (do! [time Clock.now]
        (succeed (str "hello " name " at " time)))))

(signature AppLive (Layer [Greeter] [] []))
(layer AppLive GreeterLive)

(signature greet-everyone (-> String (Effect String [] [])))
(define greet-everyone [name]
  (provide (Greeter.greet name) GreeterLive))
