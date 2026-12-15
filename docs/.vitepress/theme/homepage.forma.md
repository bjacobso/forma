---
id: forma-homepage
title: Can a language describe its own rules?
format: literate-forma
version: 0.1.0
---

# Can a language describe its own rules?

Forma is an experimental typed Lisp for building small languages. The curious part is that you write the rules of a language in the same notation as the programs that obey them — and this page itself is a single, live literate `.forma.md` document.

Every fenced `forma` block below is extracted in document order by `extractMarkdownProgram`, checked by Forma's browser compiler, and mapped back to its exact line and column in this Markdown file. Edit any block and observe how syntax, inference, programmable forms, and Effect code generation respond together.

## Chapter 1 · Syntax & Values

Start with the smallest unit: lossless S-expressions. Forma's reader preserves every token, comment, and span as a concrete tree, while pure expressions evaluate directly in the browser.

```forma
;; Pure bindings and functions in lossless S-expression syntax
(define max-retries 3)

(define retry-budget [attempt]
  (- max-retries attempt))

(define remaining-after-first (retry-budget 1))
```

## Chapter 2 · Types & Inference

You rarely need to annotate local code. Forma runs Hindley–Milner type inference across expressions and checks refined contracts (`:min`, `:max`, `:min-length`, `:pattern`) directly on types and fields.

```forma
;; Refined value contracts and inferred function signatures
(type ReleaseTag (String :pattern "^v[0-9]+\\.[0-9]+$" :min-length 4))
(type RetryLimit (Int :min 1 :max 10))

(define attempt-report [tag attempt]
  {:tag tag
   :remaining (retry-budget attempt)
   :can-retry (> (retry-budget attempt) 0)})

(define sample-report (attempt-report "v1.4" 1))
```

## Chapter 3 · Programmable Forms

Hold the program still. Change the language around it. A **prelude** introduces a new keyword with `(form ...)`, declares its slot `:types`, validates domain invariants in `:check`, pins negative cases in `:rejects`, attaches structured `:repair` edits, and elaborates to typed IR.

### The language rules (prelude)

```forma
;; Define a small release-gate vocabulary in Forma itself
(type Action (Union "process.test" "human.approve"))
(type StepIR {:kind "Step" :name Symbol :action Action :owner String})

(form (step name {:keys [action owner]})
  "Declare one checked release step."
  :examples [[(step smoke :action "process.test" :owner "ci")]]
  :rejects [
    ["(step bad :action \"process.test\" :owner \"\")"
     :release/empty-owner
     :repair "Set owner to \"release-eng\""
     :becomes "(step bad :action \"process.test\" :owner \"release-eng\")"]
  ]
  :types {:name (Declares Step) :action Action :owner String}
  :ir StepIR
  :check (fn [{:keys [owner]}]
    (if (= owner "")
      [(diag/error :code :release/empty-owner
         :slot :owner
         :message "step owner must not be empty"
         :repair {:title "Set owner to \"release-eng\""
                  :confidence :safe
                  :edits [{:at :owner :new-text "\"release-eng\""}]})]
      []))
  {:kind "Step" :name name :action action :owner owner})
```

### The program obeying those rules

```forma
;; Leave this plan untouched while you change the Action law above
(step run-suite :action "process.test" :owner "ci")
(step sign-off :action "human.approve" :owner "release-eng")
```

## Chapter 4 · Effects & Compilation

Can we see a side effect before it happens? An effectful operation's type records three things in `(Effect A [E] [R])`: the value `A` it returns, the closed set of failures `E` it can raise, and the closed set of capabilities `R` it touches. That contract survives compilation to Effect 4 TypeScript.

```forma
;; Typed errors, capabilities, and checked Effect operations
(error ConsoleUnavailable {:message String})
(error GateBlocked {:reason String})

(service Console
  (: print (-> String (Effect Unit [ConsoleUnavailable] []))))

(: announce-gate
  (-> ReleaseTag Bool (Effect ReleaseTag [GateBlocked ConsoleUnavailable] [Console.print])))
(define announce-gate [tag approved]
  (if approved
    (do! [_ (Console.print tag)]
      (succeed tag))
    (fail (GateBlocked {:reason "approval required"}))))
```

## Chapter 5 · Whole Document as One Program

Every fenced block you read and edited above is concatenated by `extractMarkdownProgram` into one coherent Forma program, with diagnostics remapped to exact `.forma.md` line and column coordinates. Explore the full compiler in the playground, browse generated prelude references, or read the language guide.
