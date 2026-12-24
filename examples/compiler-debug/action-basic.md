# Basic Action

```lisp
(import "./schema.md" [Employee])
(export mark-active)
(signature mark-active (-> Employee (Action Bool)))
(define
  mark-active
  [employee]
  (do! [_ (update! Employee employee.id {:status "active"})] true))
```
