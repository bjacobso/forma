(rule "onboarding-welcome"
  (lanes
    (lane "priority" :per-hour 4000)
    (lane "default"  :per-hour 16000))
  (when (due? "welcome-drip" 4h) (defer 4h))
  (when (tag? "unsubscribed") (skip "opted out"))
  (when (domain? "gmail.com") (send "priority"))
  (send "default"))
