# Schema

```lisp
(export
  Employer
  SectorBrand
  WorkLocation
  Employee
  Position
  Placement
  CollectiveBargainingAgreement
  AuthorizationCardTemplate
  UnionAuthorizationTask
  ExecutedAuthorizationDocument
  IntegrationEvent
  brand-of
  location-for
  placed-in
  placement-position
  placement-employer
  position-covered-by
  cba-uses-template
  task-for-placement
  task-fulfills-cba
  task-produces-document
  event-for-document)

;; =============================================================================
;; Labor Relations Ontology - Schema
;; =============================================================================
;;
;; Client-neutral model for CBA-triggered union authorization card workflow.
;;
(entity Employer
  {
    :name String
    :status String
    :repository-profile (Optional String)
    :default-delivery-channel (Optional String)})
(entity SectorBrand
  {
    :sectorbrand/name String
    :sectorbrand/display-name (Optional String)
    :sectorbrand/branding-mode (Optional String)
    :sectorbrand/status String})
(entity WorkLocation
  {
    :worklocation/name String
    :worklocation/sector (Optional String)
    :worklocation/city (Optional String)
    :worklocation/state (Optional String)
    :worklocation/status String})
(entity Employee
  {
    :first-name String
    :last-name String
    :email (Optional String)
    :phone (Optional String)
    :status String
    :global-hr-id (Optional String)
    :hire-event-id (Optional String)
    :rehire-indicator (Optional Bool)
    :cba-id (Optional String)
    :address (Optional String)
    :union-card-signed (Optional Bool)})
(entity Position
  {
    :title String
    :job-code String
    :status String
    :cba-id (Optional String)
    :sector-brand (Optional (Id SectorBrand))
    :work-location (Optional (Id WorkLocation))})
(entity Placement
  {
    :start-date Float
    :status String
    :source-system (Optional String)
    :cba-id (Optional String)
    :employee (Optional (Id Employee))
    :position (Optional (Id Position))
    :employer (Optional (Id Employer))})
(entity CollectiveBargainingAgreement
  {
    :cba/identifier String
    :cba/union-name String
    :cba/local-label (Optional String)
    :cba/sector (Optional String)
    :cba/geographic-scope (Optional String)
    :cba/effective-start (Optional Float)
    :cba/effective-end (Optional Float)
    :cba/status String
    :cba/card-template (Optional (Id AuthorizationCardTemplate))})
(entity AuthorizationCardTemplate
  {
    :authcardtemplate/template-id String
    :authcardtemplate/name String
    :authcardtemplate/version String
    :authcardtemplate/status String
    :authcardtemplate/source-system (Optional String)
    :authcardtemplate/source-reference (Optional String)
    :authcardtemplate/form-mode (Optional String)
    :authcardtemplate/disclosure-summary (Optional String)})
(entity UnionAuthorizationTask
  {
    :unionauthtask/title String
    :unionauthtask/status String
    :unionauthtask/priority (Optional String)
    :unionauthtask/assignee-role (Optional String)
    :unionauthtask/delivery-channel (Optional String)
    :unionauthtask/due-date (Optional Float)
    :unionauthtask/completed-at (Optional Float)
    :unionauthtask/template-version (Optional String)
    :unionauthtask/runtime-task-id (Optional String)
    :unionauthtask/document-instance-id (Optional String)
    :unionauthtask/employee (Optional (Id Employee))
    :unionauthtask/placement (Optional (Id Placement))
    :unionauthtask/cba (Optional (Id CollectiveBargainingAgreement))})
(entity ExecutedAuthorizationDocument
  {
    :executeddocument/name String
    :executeddocument/status String
    :executeddocument/signed-at (Optional Float)
    :executeddocument/template-version (Optional String)
    :executeddocument/pdf-reference (Optional String)
    :executeddocument/structured-data-reference (Optional String)
    :executeddocument/routing-status (Optional String)
    :executeddocument/task (Optional (Id UnionAuthorizationTask))
    :executeddocument/employee (Optional (Id Employee))
    :executeddocument/cba (Optional (Id CollectiveBargainingAgreement))})
(entity IntegrationEvent
  {
    :integrationevent/event-type String
    :integrationevent/status String
    :integrationevent/target-system (Optional String)
    :integrationevent/emitted-at (Optional Float)
    :integrationevent/payload-summary (Optional String)
    :integrationevent/task (Optional (Id UnionAuthorizationTask))
    :integrationevent/document (Optional (Id ExecutedAuthorizationDocument))
    :integrationevent/employee (Optional (Id Employee))})
(relation brand-of SectorBrand Employer {})
(relation location-for WorkLocation SectorBrand {})
(relation placed-in Employee Placement {})
(relation placement-position Placement Position {})
(relation placement-employer Placement Employer {})
(relation position-covered-by Position CollectiveBargainingAgreement {})
(relation cba-uses-template CollectiveBargainingAgreement
  AuthorizationCardTemplate
  {})
(relation task-for-placement UnionAuthorizationTask Placement {})
(relation task-fulfills-cba UnionAuthorizationTask CollectiveBargainingAgreement
  {})
(relation task-produces-document UnionAuthorizationTask
  ExecutedAuthorizationDocument
  {})
(relation event-for-document IntegrationEvent ExecutedAuthorizationDocument {})
```
