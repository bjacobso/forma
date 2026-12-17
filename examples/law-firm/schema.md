# Schema

```lisp
(export
  Attorney
  Paralegal
  Client
  Contact
  Matter
  IntakePacket
  ConflictCheck
  EngagementLetter
  CaseTask
  DocumentRequest
  Invoice
  represents
  contact-at
  intake-for
  conflict-for
  matter-for
  matter-managed-by
  matter-supported-by
  engagement-letter-for
  task-for-matter
  document-request-for
  invoice-for)

;; =============================================================================
;; Law Firm Backoffice Ontology - Schema
;; =============================================================================
;;
;; Models a general law firm backoffice focused on client onboarding, conflict
;; checks, engagement letters, matter management, document requests, and billing.
;;
;; ---------------------------------------------------------------------------
;; Entity Types
;; ---------------------------------------------------------------------------
(entity Attorney
  {
    :first-name String
    :last-name String
    :email String
    :phone (Optional String)
    :bar-number String
    :practice-area (Optional String)
    :status String})
(entity Paralegal
  {
    :first-name String
    :last-name String
    :email String
    :team (Optional String)
    :status String})
(entity Client
  {
    :name String
    :type String
    :industry (Optional String)
    :phone (Optional String)
    :email (Optional String)
    :status String
    :risk-level (Optional String)
    :source (Optional String)})
(entity Contact
  {
    :name String
    :title (Optional String)
    :email String
    :phone (Optional String)
    :role String})
(entity Matter
  {
    :title String
    :practice-area String
    :status String
    :opened-date (Optional Float)
    :next-deadline (Optional Float)
    :budget (Optional Float)
    :fee-type (Optional String)
    :summary (Optional String)})
(entity IntakePacket
  {
    :intakepacket/status String
    :intakepacket/submitted-at (Optional Float)
    :intakepacket/reviewed-at (Optional Float)
    :intakepacket/notes (Optional String)})
(entity ConflictCheck
  {
    :conflictcheck/status String
    :conflictcheck/search-terms (Optional String)
    :conflictcheck/result (Optional String)
    :conflictcheck/reviewed-by (Optional String)
    :conflictcheck/reviewed-at (Optional Float)
    :conflictcheck/notes (Optional String)})
(entity EngagementLetter
  {
    :engagementletter/status String
    :engagementletter/sent-at (Optional Float)
    :engagementletter/signed-at (Optional Float)
    :engagementletter/fee-type (Optional String)
    :engagementletter/scope-summary (Optional String)})
(entity CaseTask
  {
    :casetask/title String
    :casetask/type String
    :casetask/priority String
    :casetask/status String
    :casetask/due-date (Optional Float)
    :casetask/completed-at (Optional Float)
    :casetask/assignee-role String
    :casetask/notes (Optional String)})
(entity DocumentRequest
  {
    :documentrequest/title String
    :documentrequest/status String
    :documentrequest/due-date (Optional Float)
    :documentrequest/received-at (Optional Float)
    :documentrequest/requested-from (Optional String)
    :documentrequest/notes (Optional String)})
(entity Invoice
  {
    :number String
    :status String
    :amount Float
    :issued-at (Optional Float)
    :due-date (Optional Float)
    :needs-review (Optional Bool)})

;; ---------------------------------------------------------------------------
;; Relations
;; ---------------------------------------------------------------------------
(relation represents Attorney Client
  {:since (Optional Float) :role (Optional String)})
(relation contact-at Contact Client {:primary (Optional Bool)})
(relation intake-for IntakePacket Client {})
(relation conflict-for ConflictCheck Client {})
(relation matter-for Matter Client {})
(relation matter-managed-by Matter Attorney {})
(relation matter-supported-by Matter Paralegal {})
(relation engagement-letter-for EngagementLetter Matter {})
(relation task-for-matter CaseTask Matter {})
(relation document-request-for DocumentRequest Matter {})
(relation invoice-for Invoice Matter {})
```
