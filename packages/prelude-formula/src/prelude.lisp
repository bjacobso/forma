; formula.lisp
; -----------------------------------------------------------------------------
; Purpose: Records for spreadsheet formulas checked through Embedded holes (experimental).
; Requires: a host that registers the "formula" checker from @forma-language/prelude-formula.
; Used by: Domain preludes whose forms declare (Embedded "formula" T) holes.
; -----------------------------------------------------------------------------

; A checked formula as a form's IR records it: the text as written and the
; fields it reads, from (embedded/paths :hole).
(type FormulaText {:text String :reads (List String)})
