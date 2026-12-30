(import "forma:test" [test is is= is-fail])
(import "./reminder.lisp" [Task MailError Tasks Mailer send-reminder])

(test "completed task: no email"
  (let [sent (ref-make 0)
        did-send (handle (send-reminder "t-1")
                   (Tasks.load [id] {:id id :status :done :assignee "ada@example.com"})
                   (Mailer.send [_to _body]
                     (ref-update sent (fn [n] (+ n 1)))))]
    (is= did-send false)
    (is= (ref-get sent) 0)))

(test "still open: exactly one email"
  (let [sent (ref-make 0)
        last-to (ref-make "")
        did-send (handle (send-reminder "t-2")
                   (Tasks.load [id] {:id id :status :open :assignee "ada@example.com"})
                   (Mailer.send [to _body]
                     (ref-update sent (fn [n] (+ n 1)))
                     (ref-set last-to to)))]
    (is did-send)
    (is= (ref-get sent) 1)
    (is= (ref-get last-to) "ada@example.com")))

(test "mail failure propagates MailError"
  (let [err (is-fail MailError
              (handle (send-reminder "t-3")
                (Tasks.load [id] {:id id :status :open :assignee "ada@example.com"})
                (Mailer.send [_to _body]
                  (fail (MailError {:reason "smtp-down"})))))]
    (is= err.reason "smtp-down")))
