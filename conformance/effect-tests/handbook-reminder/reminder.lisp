(export TaskStatus Task MailError Tasks Mailer send-reminder)

(type TaskStatus (Union :open :done))
(type Task {:id String :status TaskStatus :assignee String})

(error MailError {:reason String})

(service Tasks
  (: load (-> String (Effect Task))))

(service Mailer
  (: send (-> String String (Effect Unit [MailError]))))

(: send-reminder (-> String (Effect Bool [MailError] [Tasks.load Mailer.send])))
(define send-reminder [task-id]
  (let [initial (step :load-initial (Tasks.load task-id))]
    (if (= initial.status :done)
      false
      (do
        (step :wait-window (sleep (millis 0)))
        (let [latest (step :reload-task (Tasks.load task-id))]
          (if (= latest.status :open)
            (do
              (step :send-reminder
                (Mailer.send latest.assignee (str "Reminder: complete handbook task " latest.id)))
              true)
            false))))))
