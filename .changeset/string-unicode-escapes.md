---
"@forma-language/forma": minor
---

Read `\uXXXX` escapes in strings, so `"\u00e9"` is `é`. Any other unknown or malformed escape is now a parse error at the escape; the reader used to drop its backslash, so `"\u00e9"` read as `u00e9`.
