import { needsReview } from "./review.forma.md"
import { keys, type ResourceKeys } from "./library.catalog.forma.md"

const selected: ResourceKeys["Document"] = "guide"
console.log(JSON.stringify({ selected, documents: keys.Document, decisions: [needsReview(9999), needsReview(10000)] }))
