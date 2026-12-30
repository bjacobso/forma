(import "forma:test" [test is is= is-fail])
(import "./reminder.lisp" [Task MailError Tasks Mailer send-reminder])

(test "completed during 48h wait: no email"
  (let [loads (ref-make 0)
        sent (ref-make 0)
        did-send (handle (send-reminder "t-1")
                   (Tasks.load [id]
                     (let [n (ref-get loads)]
                       (ref-set loads (+ n 1))
                       (succeed {:id id
                                 :status (if (= n 0) :open :done)
                                 :assignee "ada@example.com"})))
                   (Mailer.send [_to _body]
                     (ref-update sent (fn [n] (+ n 1)))))]
    (is= did-send false)
    (is= (ref-get loads) 2)
    (is= (ref-get sent) 0)))

(test "still open at 48h: nothing at 24h, exactly one email at 48h"
  (let [sent (ref-make 0)
        last-to (ref-make "")
        f (fork
            (handle (send-reminder "t-2")
              (Tasks.load [id] {:id id :status :open :assignee "ada@example.com"})
              (Mailer.send [to _body]
                (ref-update sent (fn [n] (+ n 1)))
                (ref-set last-to to))))]
    (clock-advance (hours 24))
    (is= (ref-get sent) 0)
    (clock-advance (hours 24))
    (let [did-send (join f)]
      (is did-send)
      (is= (ref-get sent) 1)
      (is= (ref-get last-to) "ada@example.com"))))

(test "park at wait-48h and resume from journal without repeating earlier calls"
  (let [phase1-loads (ref-make 0)
        parked (run-parkable
                 (handle (send-reminder "t-3")
                   (Tasks.load [id]
                     (ref-update phase1-loads (fn [n] (+ n 1)))
                     (succeed {:id id :status :open :assignee "ada@example.com"}))
                   (Mailer.send [_to _body] (succeed nil))
                   (sleep [d] (park :duration d))))]
    (is= parked.status :parked)
    (is= parked.step "wait-48h")
    (is= parked.occurrence 0)
    (is= parked.wait.kind :duration)
    (is= parked.wait.ms 172800000)
    (is= (ref-get phase1-loads) 1)
    (let [phase2-loads (ref-make 0)
          phase2-sent (ref-make 0)
          did-send (journal-replay parked.journal
                     (handle (send-reminder "t-3")
                       (Tasks.load [id]
                         (ref-update phase2-loads (fn [n] (+ n 1)))
                         (succeed {:id id :status :open :assignee "ada@example.com"}))
                       (Mailer.send [_to _body]
                         (ref-update phase2-sent (fn [n] (+ n 1)))))
                     :on-exhausted :live)]
      (is did-send)
      (is= (ref-get phase2-loads) 1)
      (is= (ref-get phase2-sent) 1))))

(test "pre-filled send step failure propagates MailError"
  (let [sent (ref-make 0)
        err (is-fail MailError
              (handle (send-reminder "t-4")
                (Tasks.load [id] {:id id :status :open :assignee "ada@example.com"})
                (Mailer.send [_to _body]
                  (ref-update sent (fn [n] (+ n 1))))
                (step :send-reminder (fail (MailError {:reason "smtp-down"})))))]
    (is= err.reason "smtp-down")
    (is= (ref-get sent) 0)))

(test "record then replay gives same result with zero handler calls"
  (let [recorded (journal-record
                   (handle (send-reminder "t-5")
                     (Tasks.load [id] {:id id :status :open :assignee "ada@example.com"})
                     (Mailer.send [_to _body] (succeed nil))))
        replay-loads (ref-make 0)
        replay-sends (ref-make 0)
        replayed (journal-replay recorded.journal
                   (handle (send-reminder "t-5")
                     (Tasks.load [id]
                       (ref-update replay-loads (fn [n] (+ n 1)))
                       (succeed {:id id :status :done :assignee "wrong@example.com"}))
                     (Mailer.send [_to _body]
                       (ref-update replay-sends (fn [n] (+ n 1))))))]
    (is recorded.value)
    (is replayed)
    (is= (ref-get replay-loads) 0)
    (is= (ref-get replay-sends) 0)))
