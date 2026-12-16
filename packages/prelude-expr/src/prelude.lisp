; cel.lisp
; -----------------------------------------------------------------------------
; Purpose: Records for CEL expressions checked through Embedded holes (experimental).
; Requires: a host that registers the "cel" checker from @forma-language/prelude-expr.
; Used by: Domain preludes whose forms declare (Embedded "cel" T) holes.
; -----------------------------------------------------------------------------

; A checked expression as a form's IR records it: the text as written and the
; paths it reads, from (embedded/paths :hole).
(type CelText {:text String :reads (List String)})
