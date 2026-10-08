# Provider credentials and inference isolation

This contract covers owner-scoped credential management and inference, not live
provider acceptance or overall production readiness. The approved implementation
is `thoughts/shared/plans/2026-10-06-provider-credential-isolation.md`.

## Policy and management

- BYOK is the default. `ALLOW_OPERATOR_INFERENCE_FALLBACK` defaults to `false`
  and accepts only the exact strings `true` and `false`.
- Protected procedures derive the owner from authentication. Save, replace,
  status and idempotent removal operate on the existing encrypted
  `(userId, provider)` row. They never accept a browser-supplied owner.
- Provider IDs are known API-key providers, at most 64 characters. Secrets are
  nonempty after trimming, at most 4,096 characters, with Unicode control
  characters rejected before trimming. Local and OAuth providers cannot receive
  an inference API key. SMTP remains a separate credential consumer.
- A readable personal row wins. Only an absent row may use the same provider's
  explicitly enabled, configured operator credential. A corrupt personal row,
  provider rejection or invalid operator credential fails closed; it never
  switches owner, provider, model or credential source.
- Removing a personal key does not delete operator configuration. With fallback
  enabled, operator-funded access may remain; removal feedback states this.
- The provider registry contains public metadata only. Status/discovery,
  simulations and option loading do not seed clients or make paid requests.

`ProviderCredentialService` in `apps/api/src/services/provider-credentials.ts`
centralizes these rules. No schema migration or new provider SDK was required.

## Status is not verification

The shared owner status distinguishes:

| Field | Meaning |
| --- | --- |
| `personalState` | `missing`, `configured` or `unreadable` |
| `source` | `personal`, `operator`, `local` or `none` |
| `executionSupport` | `local`, `text`, `media`, `setup-required` or `unsupported` |
| `hasKey` | A readable personal key only, never operator/local readiness |
| `available` | Execution eligibility or installed-local metadata, not a live key check |

Model Hub and the selector display saved-but-unverified, unreadable,
operator-funded, local, missing and unsupported/setup states separately.
Cloudflare, Azure, Bedrock and Copilot setup cannot be completed merely by saving
a key. Remote `huggingface-inference` media credentials are distinct from local
keyless transformers. Unsupported stored API-key rows remain removable or
replaceable without enabling unsupported text execution.

## Fresh dispatch and explicit identity

The API binds the authenticated actor in server-side callbacks, then resolves
the current selected-provider credential inside every completion, stream or
media dispatch. This includes each agent iteration, manual/background and
single-node pipelines, batch, resume, nested/shared children and cron firing.
Cron also reloads current active-job ownership and its pipeline association.
Shared-child inference uses the initiating actor, not the child's owner.

Rotation/removal committed before the next resolution affects that dispatch.
An already dispatched request may finish; this contract does not retract a key
from an in-flight HTTP operation. No settled secret cache or schedule-time key
snapshot is retained.

Selections carry both provider and model. A legacy bare model must resolve
uniquely through exact catalog/installed-local identity or fail explicitly.
The default is installed local inference only, never an automatically selected
paid cloud model. OpenAI-compatible aliases retain their selected identity.

Provider failures use fixed-message typed categories and safe HTTP status.
Adapters do not propagate upstream bodies, credential URLs or exception causes
into public errors, logs, Sentry, messages or pipeline outputs. Google uses
`x-goog-api-key`, not a key query parameter. Failed, empty or malformed generation
does not become successful content or trigger alternate-provider/tool fallback.

## Python and remote media boundaries

`/api/internal/llm/complete` and `/api/internal/llm/stream` require service
authorization before parsing or dispatch. Browser JWTs, Origin-bearing requests
and ambiguous authorization headers are denied. Requests require an existing
owner and bounded, strict provider/model/message/tool options; no raw key or
caller-selected upstream URL is accepted. Bodies are capped at 512 KiB,
normalized stream events/pending buffers at 512 KiB and streams at 2 MiB.

Service-token aliases are `AGENT_API_KEY`, then `INTERNAL_API_KEY`, then
`INTERNAL_API_TOKEN`. Missing configuration denies these bridge/chat paths.
The API/runtime connection must use protected loopback/private transport or
authenticated TLS. A compromised service token can impersonate existing owners;
the bridge is a trusted backend boundary, not a public tenant API.

Authenticated Python chat ingress creates a frozen request-local context.
Every cloud generation obtains normalized content/events from the API, never a
provider key. Cloud environment/SDK discovery, global Google configuration and
owner availability caching are removed. Unmapped public webhook identifiers
remain local-only, even if an external ID equals a real owner's ID. Local HF
loads cached files with `local_files_only=True` and `token=False`. Clients and
generators close on success, failure and cancellation.

Pipeline/MCP remote image/audio use API-owned media callbacks that return
outputs, not keys. Package-level `HF_TOKEN` shortcuts are removed. Offline MIME
and byte checks do not establish valid rendering or live HF model support.

## Browser secret and cancellation behavior

One controlled key form keeps its draft ephemeral. Draft and reveal state clear
on submission, cancel, Escape, provider/account change and unmount. The
application does not store/reconstruct/copy saved keys in browser storage.
Failures use constant actionable text, not server/upstream error bodies.
Successful mutations refetch authoritative status rather than invent readiness.
Owner/epoch/generation and form-current checks reject stale asynchronous results.

Cancelling an editor cannot undo a save already submitted to the server. Its
encrypted row may exist afterwards, but a delayed status refresh must not select
a cloud model after cancellation. Operator funding and in-flight removal limits
are explicit rather than silently presented as revocation or personal readiness.

## Reproducible verification and limits

Use only the checked-in public `e2e/.env.example` and the owned integration
stack. Root gates, full API/browser tests and the separate sanitized Python gate
are documented in `e2e/README.md`. Preserve actual rate budgets, timeouts and
zero browser retries; no paid requests or production credentials are authorized.

The provider suites use real encrypted A/B rows and actual adapter headers with
offline HTTP, current cron callbacks, API recreation and real Python-process
loopback. Browser tests exercise real key CRUD plus explicit UI/error fixtures;
the chat-send fixture stops before paid generation. Eight observability cases
exercise completion/stream failures through actual Pino and isolated Sentry SDK
envelopes using an offline transport. That is not external Sentry delivery.

See the completion matrix and bounded direct reviews for measured snapshot
results. Live key validity, billing/model/protocol support, remote media,
production TLS/container/restart, general runtime ingress, signed channel
identity, workspace sandboxing, quotas, durable chat/run coordination and full
model lifecycle remain distinct acceptance work.
