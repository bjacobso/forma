---
"@forma-language/forma": patch
---

Fix TypeScript IR builder inference through callbacks, helper bindings and record updates. Preserve special record keys and distinguish recursive helpers with colliding names. Use `Symbol.for(name)` for symbols inside syntax trees and the generated `formaOrderedRecord` helper for ordered numeric keys. Ambiguous numeric-key order now raises an error instead of silently reordering data.

Align generated IR with elaboration for optional fields, JSON nulls and collection membership. Add `assertBuilderParity` to the Node entry point for exact comparison against source examples. SDKs can require ordered inputs with `FormaOrderedRecord<V>`.
