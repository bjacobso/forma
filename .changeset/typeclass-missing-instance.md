---
"@forma-language/forma": patch
---

Reject programs that call a type class method at a concrete type with no matching instance in scope (including `:extends` superclass obligations) with `typecheck/missing-instance`, even when the class has no registered instances. Polymorphic definitions constrained on type variables continue to generalize without instances in scope.
