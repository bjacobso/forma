# Northwind Field Service — Dispatch Rules

This literate Forma document defines three dispatch policies and two safety
guarantees over nested job facts (`job.custom_attributes.site_type` and
`job.custom_attributes.permit_verified`).

## Dispatch Policies

```forma
(policy commercial-safety-briefing
  :when (= job.custom_attributes.site_type "commercial")
  :effect :safety-briefing)

(policy industrial-hazmat-briefing
  :when (or (= job.custom_attributes.site_type "industrial")
            (= job.dispatch_tier "hazmat"))
  :effect :safety-briefing)

(policy incomplete-metadata-signoff
  :when (or (null? job.custom_attributes.site_type)
            (= job.custom_attributes.permit_verified false))
  :effect :supervisor-signoff)
```

## Safety Guarantees

```forma
(guarantee high-risk-sites-get-safety-briefing
  :description "Commercial, industrial, and hazmat jobs always receive a safety briefing."
  :when (or (= job.custom_attributes.site_type "commercial")
            (= job.custom_attributes.site_type "industrial")
            (= job.dispatch_tier "hazmat"))
  :requires :safety-briefing)

(guarantee null-site-without-permit-gets-signoff
  :description "Jobs with an explicitly null site_type and absent permit_verified require supervisor signoff."
  :when (and (null? job.custom_attributes.site_type)
             (absent? job.custom_attributes.permit_verified))
  :requires :supervisor-signoff)
```
