/**
 * Preloaded `@forma/effect-pdf` prelude package and starter invoice module.
 *
 * Defines declarative `table`, `section`, `page`, and `document` forms with
 * checked data bindings that elaborate to typed document IR.
 */

export const effectPdfPrelude = `; pdf.lisp
; -----------------------------------------------------------------------------
; Purpose: Declarative typed PDF document forms with checked data bindings.
; Requires: kernel.lisp, compiler.lisp.
; -----------------------------------------------------------------------------

(type PageSize (Union :letter :a4 :legal))
(type Orientation (Union :portrait :landscape))
(type Align (Union :left :center :right))
(type BindingFieldIR {:name Keyword :type Type})

(define bindings->ir [fields]
  (map (fn [[key field-type]] {:name key :type field-type}) fields))

(type TableIR
  {:kind "Table"
   :name Symbol
   :columns (List String)
   :rowSchema (List BindingFieldIR)
   :align (Optional Align)})

(type SectionIR
  {:kind "Section"
   :name Symbol
   :title String
   :bindings (List BindingFieldIR)
   :table (Optional Symbol)})

(type PageIR
  {:kind "Page"
   :name Symbol
   :size PageSize
   :orientation (Optional Orientation)
   :sections (List Symbol)})

(type DocumentIR
  {:kind "Document"
   :name Symbol
   :title String
   :pages (List Symbol)
   :data (List BindingFieldIR)})

(form (table name {:keys [columns row-schema align]})
  "Declares a typed data table with a checked row binding schema."
  :examples
    [[(table LineItems
        :columns ["Description" "Qty" "Amount"]
        :row-schema {:description String :qty Int :amount-cents Int}
        :align :right)]]
  :types
    {:name (Declares TableDef)
     :columns (List String)
     :row-schema (Record Type)
     :align (Optional Align)}
  :ir TableIR
  {:kind "Table"
   :name name
   :columns columns
   :rowSchema (bindings->ir row-schema)
   :align align})

(form (section name {:keys [title bindings table]})
  "Declares a document section with checked field bindings and an optional table."
  :examples
    [[(section Header :title "Invoice" :bindings {:invoice-id String :issued-on String})]]
  :types
    {:name (Declares SectionDef)
     :title String
     :bindings (Record Type)
     :table (Optional (Refers TableDef))}
  :ir SectionIR
  {:kind "Section"
   :name name
   :title title
   :bindings (bindings->ir bindings)
   :table table})

(form (page name {:keys [size orientation sections]})
  "Declares a page layout composed from checked section references."
  :examples
    [[(section Header :title "Invoice" :bindings {:invoice-id String})
      (page FirstPage :size :letter :orientation :portrait :sections [Header])]]
  :types
    {:name (Declares PageDef)
     :size PageSize
     :orientation (Optional Orientation)
     :sections (List (Refers SectionDef))}
  :ir PageIR
  {:kind "Page"
   :name name
   :size size
   :orientation orientation
   :sections sections})

(form (document name {:keys [title pages data]})
  "Declares a typed PDF document template with checked root data bindings."
  :examples
    [[(section Header :title "Invoice" :bindings {:invoice-id String})
      (page FirstPage :size :letter :sections [Header])
      (document Invoice :title "Customer Invoice" :pages [FirstPage] :data {:invoice-id String})]]
  :types
    {:name (Declares DocumentDef)
     :title String
     :pages (List (Refers PageDef))
     :data (Record Type)}
  :ir DocumentIR
  {:kind "Document"
   :name name
   :title title
   :pages pages
   :data (bindings->ir data)})
`;

export const effectPdfStarter = `; Declarative invoice template with checked data bindings.
; Preview Portal rendering is planned; today Forma checks bindings and emits typed IR.

(table LineItems
  :columns ["SKU" "Description" "Qty" "Unit Price"]
  :row-schema {:sku String :description String :qty Int :unit-cents Int}
  :align :right)

(section BillTo
  :title "Bill To"
  :bindings {:customer-name String :billing-email String :po-number (Optional String)})

(section Charges
  :title "Line Items"
  :bindings {:currency String :tax-basis-points Int}
  :table LineItems)

(section Totals
  :title "Summary"
  :bindings {:subtotal-cents Int :tax-cents Int :total-cents Int :due-date String})

(page InvoicePage
  :size :letter
  :orientation :portrait
  :sections [BillTo Charges Totals])

(document CustomerInvoice
  :title "Customer Invoice"
  :pages [InvoicePage]
  :data {:invoice-id String :issued-on String :customer-name String :total-cents Int})
`;
