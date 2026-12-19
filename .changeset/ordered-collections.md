---
"@forma-language/forma": minor
---

Check and emit `distinct` and `rest` for lists in Effect programs. The evaluator now deduplicates boxed floats by numeric value and retains the first occurrence in input order.

Effect programs check `first` and `nth` as Option-valued reads. Functions declaring a bare element result for `first` now need to handle absence, for example with `get-or-else`. An unsupported Effect `contains?` call now produces a located diagnostic.
