---
"@forma-language/forma": patch
---

Effect TypeScript generation and the in-process Effect interpreter no longer
guess a type when a checked program has a node with no inferred type. Such a
node now fails with a `Projection invariant` error naming the node kind and
source span. No program in the conformance corpora reaches one.
