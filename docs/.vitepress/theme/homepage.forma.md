---
id: forma-homepage
title: Onboarding rules are programs. Check them before they run.
format: literate-forma
version: 0.2.0
---

# Onboarding rules are programs. Check them before they run.

A staffing account is configuration: the forms a placement needs, who owes each one, and what may happen once they are done. Forma is an experimental typed Lisp in which that vocabulary is a library you write, and a checker rejects a bad rule at the line its author wrote. This page is itself a single, live literate `.forma.md` document.

Every fenced `forma` block below is extracted in document order by `extractMarkdownProgram`, checked by Forma's browser compiler, and mapped back to its exact line and column in this Markdown file. Edit any block and watch the values, the types, the account's vocabulary, and the generated Effect TypeScript respond together.

## Chapter 1 · Values

Start with one account setting and one function over it. Forma's reader keeps every token, comment, and span, and pure expressions evaluate directly in the browser.

```forma
;; How many times an open onboarding task may nudge a worker
(define reminder-limit 3)

(define reminders-left [sent]
  (- reminder-limit sent))

(define left-after-first (reminders-left 1))
```

## Chapter 2 · Types

You rarely annotate local code. Forma infers types across expressions and checks refined contracts (`:min`, `:max`, `:min-length`, `:pattern`) on the values an account carries around.

```forma
;; Refined contracts for account values, and an inferred function
(type WorkerId (String :pattern "^w-[0-9]+$" :min-length 3))
(type ReminderLimit (Int :min 1 :max 10))

(define task-status [worker sent]
  {:worker worker
   :remaining (reminders-left sent)
   :can-remind (> (reminders-left sent) 0)})

(define sample-status (task-status "w-1042" 1))
```

## Chapter 3 · The account's vocabulary

Hold the account still. Change the library around it. A **prelude** introduces a keyword with `(form ...)`, declares its slot `:types`, validates domain invariants in `:check`, pins negative cases in `:rejects`, attaches structured `:repair` edits, and elaborates to typed IR.

### The compliance library (prelude)

```forma
;; The forms this library publishes, and the one keyword accounts use
(type FormKey (Union "irs.w-4-2026" "client.site-safety"))
(type RequirementIR {:kind "Requirement" :name Symbol :form FormKey :assignee String})

(form (requirement name {:keys [form assignee]})
  "Declare one form a placement owes, and who completes it."
  :examples [[(requirement tax :form "irs.w-4-2026" :assignee "employee")]]
  :rejects [
    ["(requirement bad :form \"irs.w-4-2026\" :assignee \"\")"
     :onboarding/empty-assignee
     :repair "Set assignee to \"employee\""
     :becomes "(requirement bad :form \"irs.w-4-2026\" :assignee \"employee\")"]
  ]
  :types {:name (Declares Requirement) :form FormKey :assignee String}
  :ir RequirementIR
  :check (fn [{:keys [assignee]}]
    (if (= assignee "")
      [(diag/error :code :onboarding/empty-assignee
         :slot :assignee
         :message "a requirement needs someone to complete it"
         :repair {:title "Set assignee to \"employee\""
                  :confidence :safe
                  :edits [{:at :assignee :new-text "\"employee\""}]})]
      []))
  {:kind "Requirement" :name name :form form :assignee assignee})
```

### An account that uses it

```forma
;; Leave this account untouched while you change the library above
(requirement tax-withholding :form "irs.w-4-2026" :assignee "employee")
(requirement site-safety :form "client.site-safety" :assignee "employee")
```

## Chapter 4 · Effects

What can an automation touch? An effectful operation's type records three things in `(Effect A [E] [R])`: the value `A` it returns, the closed set of failures `E` it can raise, and the closed set of capabilities `R` it uses. That contract survives compilation to Effect 4 TypeScript.

```forma
;; Typed failures, declared capabilities, and a checked operation
(error PayrollUnavailable {:message String})
(error NotCleared {:reason String})

(service Payroll
  (: enroll (-> String (Effect Unit [PayrollUnavailable] []))))

(: release-to-payroll
  (-> WorkerId Bool (Effect WorkerId [NotCleared PayrollUnavailable] [Payroll.enroll])))
(define release-to-payroll [worker cleared]
  (if cleared
    (do! [_ (Payroll.enroll worker)]
      (succeed worker))
    (fail (NotCleared {:reason "requirements outstanding"}))))
```

## Chapter 5 · One document, one program

Every fenced block you read and edited above is concatenated by `extractMarkdownProgram` into one Forma program, with diagnostics remapped to exact `.forma.md` line and column coordinates. Explore the full compiler in the playground, browse generated prelude references, or read the language guide.
