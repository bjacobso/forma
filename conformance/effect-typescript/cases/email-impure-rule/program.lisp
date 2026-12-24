; Rejects a rule that calls a service.
(rule "launch-warmup-3"
  (lanes
    (lane "gmail"   :per-hour 2000)
    (lane "default" :per-hour 16000))
  (when (due? "value-path" 6h) (defer 6h))
  (when (= (Mailer.deliver "gmail" "x") 1) (skip "already bought"))
  (when (domain? "gmail.com") (send "gmail"))
  (send "default"))

(error RateLimited {:retry-in-hours Int})
(error Bounced {:reason String})
(service Mailer
  (signature deliver (-> EmailLane String (Effect Unit [RateLimited Bounced]))))

(signature run-warmup (-> EmailContact (Effect EmailDecision [] [Mailer.deliver])))
(define run-warmup [contact]
  (let [decision (launch-warmup-3 contact)]
    (match decision
      (EmailDecision.Send s)
        (catch (do! [_ (Mailer.deliver s.lane contact.email)] decision)
          (RateLimited e) (defer e.retry-in-hours)
          (Bounced e) (skip e.reason))
      (EmailDecision.Defer d) decision
      (EmailDecision.Skip s) decision)))
