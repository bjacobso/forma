/**
 * Preloaded `@forma/workflows` prelude package and starter Stripe/Slack refund workflow.
 *
 * Defines declarative `trigger`, `step`, and `workflow` forms with closed
 * capability and error contracts.
 */

export const workflowsPrelude = `; workflows.lisp
; -----------------------------------------------------------------------------
; Purpose: Typed automation workflow forms with closed capability & error contracts.
; Requires: kernel.lisp, compiler.lisp.
; -----------------------------------------------------------------------------

(type TriggerKind (Union :webhook :schedule :event :manual))
(type RetryPolicy (Union :none :fixed :exponential))
(type SchemaFieldIR {:name Keyword :type Type})

(define schema->ir [fields]
  (map (fn [[key field-type]] {:name key :type field-type}) fields))

(type TriggerIR
  {:kind "Trigger"
   :name Symbol
   :on TriggerKind
   :source String
   :payload (List SchemaFieldIR)})

(type StepIR
  {:kind "Step"
   :name Symbol
   :capability String
   :input (List SchemaFieldIR)
   :output (List SchemaFieldIR)
   :errors (Optional (List Symbol))
   :retry (Optional RetryPolicy)})

(type WorkflowIR
  {:kind "Workflow"
   :name Symbol
   :trigger Symbol
   :steps (List Symbol)
   :capabilities (List String)
   :onError (Optional String)})

(form (trigger name {:keys [on source payload]})
  "Declares an automation trigger and the typed event payload it delivers."
  :examples
    [[(trigger RefundRequested
        :on :webhook
        :source "stripe.charge.refund.requested"
        :payload {:charge-id String :amount-cents Int})]]
  :types
    {:name (Declares TriggerDef)
     :on TriggerKind
     :source String
     :payload (Record Type)}
  :ir TriggerIR
  {:kind "Trigger"
   :name name
   :on on
   :source source
   :payload (schema->ir payload)})

(form (step name {:keys [capability input output errors retry]})
  "Declares a workflow step with explicit capability, I/O schemas, and closed error list."
  :examples
    [[(step IssueRefund
        :capability "Stripe.refund"
        :input {:charge-id String :amount-cents Int}
        :output {:refund-id String}
        :errors [StripeDeclined]
        :retry :exponential)]]
  :types
    {:name (Declares StepDef)
     :capability String
     :input (Record Type)
     :output (Record Type)
     :errors (Optional (List Symbol))
     :retry (Optional RetryPolicy)}
  :ir StepIR
  {:kind "Step"
   :name name
   :capability capability
   :input (schema->ir input)
   :output (schema->ir output)
   :errors errors
   :retry retry})

(form (workflow name {:keys [trigger steps capabilities on-error]})
  "Composes a trigger and ordered steps under a closed capability contract."
  :examples
    [[(trigger ManualStart :on :manual :source "ops" :payload {:id String})
      (step Notify :capability "Slack.notify" :input {:id String} :output {:ok Bool})
      (workflow SimpleFlow :trigger ManualStart :steps [Notify] :capabilities ["Slack.notify"])]]
  :types
    {:name (Declares WorkflowDef)
     :trigger (Refers TriggerDef)
     :steps (List (Refers StepDef))
     :capabilities (List String)
     :on-error (Optional String)}
  :ir WorkflowIR
  {:kind "Workflow"
   :name name
   :trigger trigger
   :steps steps
   :capabilities capabilities
   :onError on-error})
`;

export const workflowsStarter = `; Typed Stripe refund + Slack notification workflow.
; Both the declarative workflow graph and the Effect handler enforce closed capabilities & errors.

(type RefundRequest {:charge-id String :amount-cents Int :reason String :channel String})
(type RefundReceipt {:refund-id String :status String})

(error StripeDeclined {:charge-id String :message String})
(error SlackRateLimited {:retry-after Int})

(service Stripe
  (signature refund (-> String Int (Effect RefundReceipt [StripeDeclined]))))

(service Slack
  (signature notify (-> String String (Effect Unit [SlackRateLimited]))))

(trigger RefundRequested
  :on :webhook
  :source "stripe.refund.requested"
  :payload {:charge-id String :amount-cents Int :reason String :channel String})

(step IssueStripeRefund
  :capability "Stripe.refund"
  :input {:charge-id String :amount-cents Int}
  :output {:refund-id String :status String}
  :errors [StripeDeclined]
  :retry :exponential)

(step NotifyOpsSlack
  :capability "Slack.notify"
  :input {:channel String :message String}
  :output {:delivered Bool}
  :errors [SlackRateLimited]
  :retry :fixed)

(workflow StripeRefundFlow
  :trigger RefundRequested
  :steps [IssueStripeRefund NotifyOpsSlack]
  :capabilities ["Stripe.refund" "Slack.notify"]
  :on-error "escalate-to-billing-ops")

(signature execute-refund (-> RefundRequest (Effect String [StripeDeclined] [Stripe.refund Slack.notify])))
(define execute-refund [req]
  (do! [receipt (Stripe.refund req.charge-id req.amount-cents)
        _ (catch
            (Slack.notify req.channel (str "Refunded " receipt.refund-id " (" req.reason ")"))
            (SlackRateLimited _e) nil)]
    receipt.refund-id))
`;
