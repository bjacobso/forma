(type Model {:queued Int :sent Int})
(msg QueueEmail MarkSent)

(update [model message]
  QueueEmail (with (assoc model :queued (+ model.queued 1)))
  MarkSent (with (assoc model :sent (+ model.sent 1))))

(view [model]
  [:div {:class "campaign-dashboard"}
    [:span (str "Queued: " model.queued)]
    [:span (str "Sent: " model.sent)]
    [:button {:on-click QueueEmail} "Queue"]
    [:button {:on-click MarkSent} "Send"]])

(app CampaignDashboard :model Model
  :init (with (Model {:queued 0 :sent 0})))
