;; Surface regressions: Tagged unions with payload-free cases, enum-keyed maps,
;; layers with :setup bindings, and catch with tag and catch-all handlers.
(type Shape (Tagged (Circle Int) None))
(type Other (Tagged (Circle String) Empty))
(type Role (Union :admin :member))
(type Roles (Map Role Int))
(type MaybeName (Option String))
(signature roles Roles)
(define roles {:admin 1})
(signature circle (Effect Shape))
(define circle (: (Shape.Circle 7) Shape))
(signature other Other)
(define other (Other.Circle "x"))
(signature missing (Option Int))
(define missing Option.None)
(signature radius (-> Shape Int))
(define radius [shape] (match shape (Shape.Circle value) value Shape.None 0))
(service Counter (signature next (Effect Int)))
(layer
  CounterLive
  :provides
  Counter
  :setup
  [cfg {:inner {:port 8}}]
  (define base [] 1)
  (define next (+ (base) cfg.inner.port)))
(error FirstError {})
(error SecondError {})
(signature recover (-> Bool (Effect String)))
(define
  recover
  [first]
  (catch
    (if first (fail (FirstError {})) (fail (SecondError {})))
    (FirstError e)
    "first"
    err
    "fallback"))
(signature handler-error (Effect String [SecondError]))
(define
  handler-error
  (catch
    (if true (fail (FirstError {})) (fail (SecondError {})))
    (FirstError e)
    (fail (SecondError {}))
    err
    "fallback"))
