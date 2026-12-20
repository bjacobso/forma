# The ticket that arrived after clearance

This fictional onboarding policy is an executable Markdown document. The
demo reads its Forma fences, replays one case, then checks all reachable
states and replays a counterexample to a proposed policy change.

Run these commands at the repository root after the frozen install.

```sh
pnpm turbo build --filter=@forma-language/forma
node examples/lifecycle-replay/index.mjs
```

## What do we know?

The screening service reports completion separately from the reviewer's
clearance decision. The support desk may acknowledge a ticket late. This
example uses synthetic events and contains no live provider connections.

```forma
(workflow-model ScreeningReview
  :assumptions ["One case and one screening. The start date only approaches."
                "A case has one dedicated ticket. Opening may be acknowledged late."
                "Clearance is an explicit decision, never inferred from completion."]
  (initial {:case "case-17" :days 3 :screening "pending"
            :ticket "absent" :stage "onboarding"})

```

## When is a review missing?

At two days before the start date, a pending or completed screening still
requires attention. The team needs an open ticket until clearance arrives.
A clock tick alone can put a case at risk.

```forma
  (derive cleared (= state.screening "cleared"))
  (derive at-risk (and (< state.days 3) (not cleared)))
  (derive review-gap (and at-risk (not= state.ticket "open")))

```

## What should change?

Propose the same action while the gap persists. Only the support system can
confirm a ticket was opened. Clearance can arrive first. If an acknowledgement
arrives late, the desired action changes to resolving the ticket.

```forma
  (reaction request-review
    :when review-gap
    :propose {:kind "ticket.ensure-open" :key state.case
              :reason "Screening unresolved near start date"})
  (reaction close-review
    :when (and cleared (= state.ticket "open"))
    :propose {:kind "ticket.resolve" :key state.case})

```

## What can happen?

A host maps three event streams to these transitions. Each clock tick advances
one day. The model admits any opening in the last two days, including one
we did not request. Activation and resolution are controlled transitions.

```forma
  (transition day-passed
    :guard (> state.days 0)
    :update (assoc state :days (- state.days 1)))
  (transition screening-completed
    :guard (= state.screening "pending")
    :update (assoc state :screening "awaiting-review"))
  (transition screening-cleared
    :guard (= state.screening "awaiting-review")
    :update (assoc state :screening "cleared"))
  (transition ticket-opened
    :guard (and (< state.days 3) (= state.ticket "absent"))
    :update (assoc state :ticket "open"))
  (transition ticket-resolved
    :guard (some? close-review)
    :update (assoc state :ticket "resolved"))
  (transition activate
    :guard (and cleared (= state.days 0) (= state.stage "onboarding"))
    :update (assoc state :stage "active"))

```

## What must always hold?

The escalation requirement has its own threshold. Changing the operational
threshold should not silently rewrite the requirement. An open request counts
as a plan to cover a gap. Delivery and eventual resolution remain unproved.

```forma
  (law escalation-covered
    :when (and (<= state.days 2) (not= state.screening "cleared"))
    :holds (or (= state.ticket "open") (some? request-review)))
  (law activation-requires-clearance
    :when (= state.stage "active")
    :holds (= state.screening "cleared"))
  (law late-ticket-covered
    :when (and (= state.screening "cleared") (= state.ticket "open"))
    :holds (some? close-review))
  (law no-conflicting-actions
    :holds (not (and (some? request-review) (some? close-review)))))
```

## Reading the result

The first day exposes a review gap. The same keyed request remains pending
after screening completion. Clearance withdraws it. A delayed ticket then
needs resolving. The host compares current proposals with a local record
of previously accepted keys. Replaying the stream offers no second action.

The example only handles a single case with a contiguous sequence supplied
by the host. The sequence is synthetic. A real host owns event normalization,
durable idempotency, authorization, external effects, retries and reconciliation
against provider state. Never execute the history of proposals as a batch.
Check the latest snapshot before approving an action.

The finite explorer checks safety under the stated assumptions. A bounded
run that stops early is inconclusive. A counterexample is a reachable trace
in this model. It says nothing about provider guarantees or legal compliance.
