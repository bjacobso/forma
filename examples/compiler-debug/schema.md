# Schema

```lisp
(export Department Employee)
(entity Department {:name String :code (Optional String)})
(entity Employee
  {:name String :status (Optional String) :department (Optional (Id Department))})
```
