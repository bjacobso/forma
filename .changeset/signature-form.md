---
"@forma-language/forma": minor
---

Add `(signature name Type)` as the spelling for declaring the type of a definition, a service member or a typeclass method. `(: name Type)` still checks and runs as before, so existing sources need no change, and `forma fmt` keeps whichever spelling a file uses. `(: expr Type)` remains the way to ascribe a type to an expression. Diagnostics, `:doc`, completions and the documentation now show `signature`.
