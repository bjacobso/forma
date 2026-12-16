; A neutral shift-scheduling vocabulary whose messages are Liquid templates.
(type ShiftKind (Union "day" "night"))
(type Worker {:name String :email String})
(type Shift {:kind ShiftKind :hours Int :rate Float :site String :note (Option String) :starts DateTime})

(type ReminderIR {:kind "Reminder" :name Symbol :body LiquidText})
(form (reminder name body)
  "A message sent to a worker before a shift."
  :types {:name (Declares Reminder) :body (Embedded "liquid" String)}
  :scope {:body (fn [holes] {:worker (quote Worker) :shift (quote Shift)})}
  :ir ReminderIR
  {:kind "Reminder" :name name :body {:text body :reads (embedded/paths :body)}})

(type BannerIR {:kind "Banner" :when String})
(form (banner when)
  "A banner shown while a Liquid condition holds; the slot expects a Bool."
  :types {:when (Embedded "liquid" Bool)}
  :scope {:when (fn [holes] {:shift (quote Shift)})}
  :ir BannerIR
  {:kind "Banner" :when when})
