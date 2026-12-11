# Workshop booking: Forma → Effect HTTP and RPC

An isolated exploration using the root's pinned **Effect 4.1.1** and
**@effect/platform-node 4.1.1**, the HTTP API prelude and dedicated RPC prelude.
No new runtime, dependencies, deployment, or Amp workspace settings are needed.

This example uses the dual-manifest Forma package layout:
[`forma.json`](./forma.json) declares the RFC 0020 package identity, exports
`./domain.lisp`, `./http.lisp`, and `./rpc.lisp`, and records its
`@forma-language/prelude-http-api` and `@forma-language/prelude-rpc` prelude dependencies,
while [`package.json`](./package.json) declares the Node ESM runtime, scripts,
and JavaScript dependencies.

## Domain and ownership

One workshop, `ws-effect`, starts with twelve seats. Reserve one to six seats
per request. Successful reservations reduce availability; insufficient capacity
and unknown workshops are distinct typed failures. Invalid IDs, fractional seats,
missing seats, zero, and more than six seats are rejected before handlers run.

Read the files in this order:

1. `domain.lisp`: shared schemas/refinements, errors, Booking service, and the
   checked `lookup` / `reserve` operations calling that service.
2. `http.lisp`: GET `/workshops/:id`, POST `/reservations`, checked handler links.
3. `rpc.lisp`: the same queries/commands as `GetWorkshop` and `ReserveSeats`.
4. `../../preludes/rpc.lisp`: the reusable typed RPC prelude, with Forma
   `:emit` hooks producing native `Rpc.make` and `RpcGroup.make` calls.
5. `generate.mjs`: resolves the Forma module graph and links each module. HTTP
   and RPC import `domain.lisp` and their `forma:effect/*` libraries explicitly.
6. `generated/domain.ts`, `generated/http.ts`, and `generated/rpc.ts`: reproducible
   output, saved for inspection. Domain output owns the shared schemas; HTTP and
   RPC import those exact values. The linker derives these readable
   paths and their relative `.ts` imports directly from the source paths.
7. `runtime.ts`: **hand-authored**, explicit native Effect Booking implementation,
   RPC registration, HTTP/RPC transport layers and Swagger. The native RPC handlers
   reuse the generated operations; both transports reach the same repository.
8. `client.ts`: **hand-authored** native Effect RPC client using generated contracts.

For example, the RPC form emits this (not a dispatch interpreter):

```ts
Rpc.make("ReserveSeats", {
  payload: Reserve,
  success: Workshop,
  error: Schema.Union([WorkshopNotFound, NotEnoughSeats]),
})
```

The business decision is explicit in `runtime.ts`: look up availability, fail with
`WorkshopNotFound` or `NotEnoughSeats`, otherwise subtract the requested seats.
Generated code does not invent domain behavior. Runtime imports need Effect only,
not the Forma compiler.

## Reproduce

Use Node 24 and pnpm 10.20 from the repository root:

```sh
pnpm install --frozen-lockfile
pnpm exec turbo run build --filter=@forma-language/forma
pnpm --dir packages/forma pack --out /tmp/forma.tgz
npm install --prefix examples/http-rpc /tmp/forma.tgz effect@4.1.1
bash examples/http-rpc/check.sh
node examples/http-rpc/server.ts
```

The generator imports `@forma-language/forma/modules`. The commands
above install a local tarball built from this checkout.
The check builds the compiler, checks saved generation against sources, strictly
typechecks generated and native code, and runs contract-negative and transport
integration tests. To regenerate after editing a `.lisp` file:

```sh
node examples/http-rpc/generate.mjs
```

The server defaults to port 3000 (`PORT` overrides it). `/` is Swagger with
executable HTTP requests. For an orb portal, start a supervised service instead:

```sh
amp orb service start workshop-demo --command 'node examples/http-rpc/server.ts' --port 3000 --portal
```

Use the returned portal URL as `DEMO_URL` for remote requests. No persistent
service configuration is added by this example.

## Compare both transports

In another terminal, against a freshly started local server:

```sh
export DEMO_URL=http://localhost:3000
curl -sS "$DEMO_URL/workshops/ws-effect"
# {"id":"ws-effect","remaining":12}
curl -sS "$DEMO_URL/reservations" -H 'content-type: application/json' \
  -d '{"id":"ws-effect","seats":5}'
# {"id":"ws-effect","remaining":7}
node examples/http-rpc/client.ts
# RPC GetWorkshop { id: 'ws-effect', remaining: 7 }
# RPC ReserveSeats { id: 'ws-effect', remaining: 5 }
# RPC missing { _tag: 'WorkshopNotFound', id: 'ws-unknown' }
curl -sS -w '\nHTTP %{http_code}\n' "$DEMO_URL/reservations" \
  -H 'content-type: application/json' -d '{"id":"ws-effect","seats":6}'
# {"_tag":"NotEnoughSeats","id":"ws-effect","requested":6,"remaining":5}
# HTTP 409
```

For an untrusted RPC wire request (Effect's NDJSON protocol, **not JSON-RPC 2.0**):

```sh
printf '%s\n' '{"_tag":"Request","id":"1","tag":"ReserveSeats","payload":{"id":"ws-effect","seats":0},"headers":[]}' \
  | curl -sS "$DEMO_URL/rpc" -H 'content-type: application/ndjson' --data-binary @-
# Exit / Failure / Die: Expected a value greater than or equal to 1 at ["seats"]
```

NDJSON needs the final newline. HTTP invalid payloads return 400; unknown
workshops return 404; insufficient seats return 409. RPC domain errors travel
as typed failures recoverable with `Effect.catchTag`. RPC payload validation
uses Effect 4.1.1's `Die` defect envelope, not a domain error or an HTTP 400.
The tests assert this distinction and verify rejected requests leave state intact.

## Verification scope and current limits

- `demo.test.ts` uses real Effect HTTP/RPC serialization, decoders and handlers,
  including a native RPC client. It injects fetch into the Web handler: no socket
  is needed for deterministic tests. `server.ts` and `client.ts` exercise real
  sockets; the walkthrough above was also run against the supervised server.
- HTTP lowering is the existing shipped spike, not universal HTTP support.
  Its documented middleware and streaming limits still apply.
- RPC contracts use the dedicated `rpc.lisp` prelude and `@forma-language/forma/rpc`
  adapter, selected by `forma:effect/rpc`, which support named unary groups and
  checked schemas without changes to mechanics. Native handler registration is
  still explicit; streaming and middleware are not implemented. File-module RPC linking is supported.
- Refinements run at transport decoding, not as static proofs of arbitrary Forma
  expressions. Native code calling service methods directly must validate its own
  untrusted input.
- Availability is in-memory and resets on server restart. Check/update has no
  suspension, so it is atomic in one JavaScript process, not across replicas.
  No persistence, authentication, cancellation policy, idempotency or production
  reservation lifecycle is claimed. Swagger covers HTTP, not RPC.
- The full transport checks are local to the example. CI checks saved generation
  and negative generator cases against the packed distribution.
  Generated code remains reviewable; `--check` fails rather than rewriting drift.
