/**
 * Embedded browser-safe `symbolic.lisp` prelude source.
 *
 * Contains zero `node:*` imports and matches `src/prelude.lisp`.
 */

export const preludeSource: string = `; symbolic.lisp
; -----------------------------------------------------------------------------
; Purpose: Symbolic verification obligations (prove / solve) over pure Forma
;          policies, compiled to SMT-LIB2 and revalidated by the Forma
;          evaluator.
; Requires: compiler.lisp; bootstrap separately or compose via prelude packages.
; Used by: the Forma symbolic elaborator and SMT runner (browser-safe).
; -----------------------------------------------------------------------------

(type SymbolicProveIR
  {:kind "SymbolicProve"
   :name Symbol
   :description (Optional String)
   :vars RuntimeExpr
   :when (Optional RuntimeExpr)
   :holds RuntimeExpr})

(type SymbolicSolveIR
  {:kind "SymbolicSolve"
   :name Symbol
   :description (Optional String)
   :vars RuntimeExpr
   :where RuntimeExpr})

(form (prove name {:keys [description vars when holds]})
  "Declares a universal symbolic proof obligation. For every assignment to
   :vars (satisfying :when if supplied), :holds must evaluate to true. A
   counterexample is a concrete assignment satisfying :when and falsifying
   :holds, revalidated against the Forma runtime evaluator."
  :examples
    [[(prove review-required-blocks-completion
        :description "An employee requiring review cannot complete before review is done."
        :vars {:review-required? Bool :review-done? Bool}
        :when (and review-required? (not review-done?))
        :holds (not (and (or (not review-required?) review-done?))))]]
  :types {:name (Declares SymbolicProveDecl)
          :description (Optional String)
          :vars Syntax
          :when (Optional Syntax)
          :holds Syntax}
  :ir SymbolicProveIR
  {:kind "SymbolicProve"
   :name name
   :description description
   :vars vars
   :when when
   :holds holds})

(form (solve name {:keys [description vars where]})
  "Declares an existential symbolic search obligation. Searches for a concrete
   assignment to :vars satisfying :where, revalidated against the Forma runtime
   evaluator."
  :examples
    [[(solve find-eligible-pair
        :description "Find integers x and y whose sum is 10 with x > y."
        :vars {:x Int :y Int}
        :where (and (= (+ x y) 10) (> x y)))]]
  :types {:name (Declares SymbolicSolveDecl)
          :description (Optional String)
          :vars Syntax
          :where Syntax}
  :ir SymbolicSolveIR
  {:kind "SymbolicSolve"
   :name name
   :description description
   :vars vars
   :where where})
`;
