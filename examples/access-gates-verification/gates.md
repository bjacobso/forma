# Deployment Access Gates

This literate Forma specification defines environment deployment gates under
`:missing-semantics :three-valued`, demonstrating `proven`, `refuted` (when a
naive negation fails open on an absent MFA fact), and `vacuous` detection.

## Gate Rules

```forma
(gate prod-viewer-blocked
  :when (and (= req.env "prod")
             (= req.identity.role "viewer"))
  :decision :block)

(gate prod-unverified-mfa-naive
  :when (and (= req.env "prod")
             (not (= req.identity.mfa_verified true)))
  :decision :block)
```

## Gate Guarantees

```forma
(check-gate viewers-blocked-in-prod
  :description "Viewers are always blocked from deploying to prod."
  :when (and (= req.env "prod")
             (= req.identity.role "viewer"))
  :must :block)

(check-gate deployers-without-mfa-blocked-in-prod
  :description "Deployers with absent MFA must be blocked in prod (refuted under :three-valued)."
  :when (and (= req.env "prod")
             (= req.identity.role "deployer")
             (absent? req.identity.mfa_verified))
  :must :block)

(check-gate contradictory-env-gate
  :description "A request targeting both dev and prod is vacuous."
  :when (and (= req.env "dev")
             (= req.env "prod"))
  :must :block)
```
