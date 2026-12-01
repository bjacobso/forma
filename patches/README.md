# Alchemy on Effect 4.1

`alchemy@2.0.0-beta.87` natively uses Effect 4.1's `effect/crypto/SecureRandom`
and `effect/crypto/Digest` layers, so the earlier `alchemy@2.0.0-beta.84.patch`
workaround has been removed.

`pnpm check:alchemy`, included in `pnpm check`, imports the deploy/state
commands, Cloudflare provider, and Forma stack. It compiles production and two
PR stages offline to check Worker names, domain isolation, routes, and removal
policy. It loads Cloudflare's state-store/auth contributions and lifecycle
functions without running them, and checks offline PKCE/state generation and
client-secret authorization without authentication, remote state access, token
exchange, planning, or deployment.
