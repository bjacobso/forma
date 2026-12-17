; liquid.lisp
; -----------------------------------------------------------------------------
; Purpose: Records for Liquid text checked through Embedded holes (experimental).
; Requires: a host that registers the "liquid" checker from @forma-language/prelude-liquid.
; Used by: Domain preludes whose forms declare (Embedded "liquid" String) holes.
; -----------------------------------------------------------------------------

; A checked template as a form's IR records it: the text as written and the
; paths it reads, from (embedded/paths :hole).
(type LiquidText {:text String :reads (List String)})
