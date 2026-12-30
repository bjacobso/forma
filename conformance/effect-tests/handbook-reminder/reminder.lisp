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
  (let [task (Tasks.load task-id)]
    (if (= task.status :open)
      (do
        (Mailer.send task.assignee (str "Reminder: complete handbook task " task.id))
        true)
      false)))
