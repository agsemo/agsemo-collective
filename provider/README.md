# CollectiveProvider and the Telegraph network

`src/provider.mts` is an HTTP handler that sells one service: verification of a
released public procedure capsule for an exact API contract. This page records
what the Telegraph documentation requires from a provider ("Miner") so the
handler can be registered later. It was written from the pages listed below on
2026-12-01.

Status in one line: the handler exists and is tested locally. Nothing is
registered, no wallet or key exists for it, no on-chain transaction was sent and
no request was made to any Telegraph node.

## The service

| | |
| --- | --- |
| `GET /provider/health` | Liveness and provider identity |
| `GET /provider/capabilities` | Machine-readable description: name, version, request schema, response schema, limits, data and operator statements |
| `POST /provider/query` | Body `{request_id, contract_version, contract_digest, task:{domain, goal}}` |

Response to a query: `{request_id, status, capsule?, attestation_summary?,
attestation?, reason?, provider:{id, operator}, served_at, response_digest}`
with `status` one of `matched`, `no_match`, `incompatible`.

Properties enforced by the handler (all covered by `test/provider.test.mts`):

- JSON content type only, body size limit (default 8192 bytes), strict schema
  with unknown fields rejected, in-memory rate limit per client address.
- Idempotency per `request_id`: the same body returns the same response, a
  different body returns 409.
- Only capsules from the injected catalog are served, only if they are marked
  public, match the query exactly and pass `assertPublicSafe`. The injected
  `verify` function must vouch for them, otherwise the answer is `no_match`.
- A different contract version or digest in a known domain returns
  `incompatible`, never a nearby capsule.
- Nothing from the request is executed. `task.goal` is informational.
- The data is labelled synthetic and the operator is labelled `same-team`
  unless the deployment configures otherwise (`provider` option).

The buying side calls `parseProviderResponse(json)`. It accepts only a JSON
object, recomputes `response_digest`, checks that the capsule is a bounded
procedure and that the attestation summary is bound to it, and returns the
capsule as untrusted data (`trusted: false`). Signature, attestation,
applicability and lifecycle checks still have to pass locally before anything
runs. Free text is never accepted as a capsule.

## What the Telegraph documentation requires

Sources:

- Overview: <https://anjoman.ai/docs/miners/miner-overview>
- YAML configuration: <https://anjoman.ai/docs/miners/yaml-config>
- Registration: <https://anjoman.ai/docs/miners/miner-registration>
- Miner validation: <https://anjoman.ai/docs/miners/miner-validation>
- Direct miner call: <https://anjoman.ai/docs/using/engine-ask>
- Intents: <https://anjoman.ai/docs/using/intents>
- Addresses and parameters: <https://anjoman.ai/docs/protocol/addresses-and-params>
- `https://docs.telegraphprotocol.com/` redirects (301) to <https://anjoman.ai/docs>.

### Endpoint shape

A miner is a "declarative YAML file instead of code" that points at an
upstream HTTP API. The documentation does not prescribe one request or response
shape for the upstream. Each YAML `endpoints[]` entry declares the upstream
`path`, `external_path`, `method` (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`),
`description` and `params`; `external_path` is appended to `base_url`. Responses
are read as JSON and success is decided by HTTP status unless `errors.status_path`
is set. The upstream must be a live public endpoint. The documentation states no
request timeout.

A direct call goes through `POST /engine/v1/ask/{minerId}` and has two forms:

- Native form: `method`, `endpoint` (must match the YAML declaration), `payload`
  (forwarded as the body, or as query parameters for `GET`), optional
  `acknowledge_warnings`. The response carries the raw upstream output as
  `result` with `result_shape: "raw"`.
- Canonical form: `intent`, `params`, optional `query`, `context`,
  `acknowledge_warnings`. The node maps the params onto the miner's API itself.

Every direct call is paid per request through x402 or escrow; the first request
returns `402 Payment Required`.

Fit with this handler: the native form forwards `payload` as the body of
`POST /provider/query`, which is exactly the body the handler expects, so no
different endpoint shape was needed. The canonical form depends on how the
node's parser maps an intent onto our four body params (`request_id`,
`contract_version`, `contract_digest`, `task`). That cannot be confirmed
without a live registration.

### YAML mapping fields

Top-level fields named in the documentation: `version` (always `"1"`), `kind`
(`miner`, `validator` or `subnet`), `id` (numeric, must be unused), `slug`
(kebab-case, held by the registering wallet), `name`, `base_url` (`http://` or
`https://`), `protocol`, `description`, `input_schema`, `output_schema`,
`intent_mapping`, `polling`, `cache_ttl_sec`, `rate_limit_per_sec`,
`circuit_threshold`, `circuit_cooldown_seconds`, and the optional blocks `docs`,
`limitations`, `errors`, `auth`, `endpoints`, `semantics`, `on_chain`. The schema
rejects unknown keys at every level.

Endpoint fields: `path`, `external_path`, `method`, `description`, `intents`,
`params`, `endpoint_base_url`, `content_type`, `multipart_fields`, `param_map`.
`params` are grouped by location (`body`, `query`, `path`, `header`,
`multipart`), each with `required` and `optional` lists of `name`, `type`,
`intents` (or `["*"]`) and `description`. At least one endpoint must declare
`intents`; an endpoint without them is accepted as a utility endpoint with a
warning.

`semantics.supported_intents` is required and must list intents, not prefixes.
`semantics.signal_mapping` accepts only `confidence_field`, `label_field` and
`reason_field`. Every intent used in an endpoint must also be listed in
`semantics.supported_intents`.

`auth` is optional; "Keys are never placed in the YAML": they are installed
against the slug and signed by the registering wallet. The registered YAML is
public, pinned to IPFS and hashed on-chain.

`provider/collective-provider.example.yaml` follows this format. It maps
`POST /provider/query` with the four documented body params and
`GET /provider/health` as a utility endpoint, declares `errors.message_path` and
`errors.code_path` for our `{error, message}` error bodies, declares the body
size and rate limits under `limitations`, and sets `semantics.signal_mapping.label_field`
to `status`. It contains placeholders for `id`, `slug`, `base_url` and for the
intent (see "Open issues"). It was syntax-checked as YAML only; it has not been
validated by a Telegraph node.

### Registration steps

From the registration page (permissionless, "No approval needed"):

1. Prepare the YAML and choose canonical intents (`isCanonicalIntent`, exact
   and case-sensitive; a prefix such as `FX_NOW` is refused).
2. Compute the SHA-256 of the YAML (not keccak256) and prefix it with `0x`.
3. Host the YAML at a stable public URL (IPFS recommended, HTTPS acceptable) and
   keep it reachable while registered. Served bytes must match the hash.
4. Approve the Diamond contract to spend the bond, then call
   `registerMiner(string,bytes32,address,uint256,string[])` with `yamlUrl`,
   `yamlHash`, `feeAddress` (non-zero EVM payout address), `minPriceUsdc`
   (6-decimal USDC, minimum `10000`) and `supportedIntents`. A free dry run with
   `cast call` is available. The recommended path is the web interface at
   `anjoman.ai/dashboard/earn`, which also stores the API key.
5. Confirm the `MinerRegistered` event (`registrationId`, `miner`, `yamlUrl`,
   `yamlHash`, `feeAddress`, `minPriceUsdc`, `supportedIntents`) and read the
   record with `getMiner(registrationId)`.
6. Wait about 10 to 15 minutes. The node fetches the YAML, verifies the hash,
   validates the schema, then asks 5 questions per intent (wait up to 90 seconds
   per answer). The miner goes live only if every intent passes. Status is
   available from `GET https://devnode.telegraphprotocol.com/api/miners/{registrationId}`
   (`activation_status`, `rejection_reason`) and `.../validation`.
7. A rejection is fixed with `updateMiner`, not by registering again.

Validation grading: no more than 2 of 5 questions may be unanswered and at least
3 of 5 must pass. Timeouts, connection errors and any HTTP error status, 4xx
included, count as unanswered. For intent kinds other than deterministic, hybrid
and judgment the node checks liveness only (non-empty answer that is not
HTML and not only an `error`).

### Bond, token and network

- Network: Ethereum Sepolia testnet, chain ID 11155111. The pages give no
  mainnet contract addresses.
- Diamond: `0x72a70e949362670Bf8bceAd24eFC5b8f950aa08b`, test USDC:
  `0xcc194e1a843B658526D0D5C431f670028582Ae17` (6 decimals, anyone can mint),
  RPC `https://ethereum-sepolia-rpc.publicnode.com`. These are quoted from the
  documentation and must be re-checked on the Addresses and Parameters page
  before use; the registration page itself says to check there for current ones.
- Bond: paid in test USDC at 1 USDC per $1: $1 for the first intent, $0.10 each
  for intents 2 to 9, $0.07 each after that. It is returned on deregistration
  and withdrawn with `withdrawMinerBond()` after 2 days. The documentation says to
  read current values from the contract (`minerBondParams()`, `quoteMinerBond`)
  instead of relying on the printed figures.
- Gas: a small amount of Sepolia ETH.
- Registration may be closed during a network migration (revert
  `registration opens when the migration closes`).
- Earnings: 40% of each payment goes to miners; the miner claims USDC with
  `claimMinerEntitlement`.

This agrees with spec 13.8: the V2 changelog mentioned MACHINA bonds, while the
registration and addresses pages now say test USDC. The owner of the integration
must re-confirm the parameters on the day of registration and keep the
confirmation.

## What the handler already satisfies

| Requirement | Status |
| --- | --- |
| Public HTTPS upstream returning JSON | Handler returns JSON for every path. HTTPS and a public host are deployment work, not done. |
| Body fields declared in `params.body` | Match `request_id`, `contract_version`, `contract_digest`, `task` exactly. |
| Native direct call (`method`, `endpoint`, `payload`) | Compatible: `payload` is the query body. |
| Error body mapping (`errors.message_path`, `errors.code_path`) | Errors are `{error, message}`. |
| Declared limits | 8192-byte body and 30 queries per 60 seconds, as in the example YAML. |
| No keys in YAML | True for the example file. |
| Never returning private data | Enforced and tested. |

## What is NOT done

- No registration: no YAML hosted, no hash computed, no `registerMiner` call, no
  `registrationId`, no activation.
- No wallet, private key, fee address, Sepolia ETH or test USDC. Nothing here
  creates or holds one.
- No deployment: the handler is not served on a public HTTPS host.
- No request was sent to `devnode.telegraphprotocol.com`, `anjoman.ai` services or
  any node. Only documentation pages were read.
- No direct call through `/engine/v1/ask/{minerId}` and therefore no payment.
- The documented validation endpoint `POST https://anjoman.ai/dashboard/validate`
  is stated by its own page to answer 404, so the example YAML was not checked
  against it.
- `intent_mapping` is not used. It needs the node's parser model and is
  optional.

## Open issues for the person who registers

1. Intent. Registration needs canonical on-chain intents. The pages name
   examples (`FX_NOW_EUR`, `CHAT_COMPLETION_GENERAL`, `CONTENT_EXTRACTION_GENERAL`,
   `CODE_REVIEW`, `TASK_COMPLETION`, `AGENT_TASK`) but no intent for procedure
   verification, and say the `_GENERAL` list comes from the node endpoint
   `/engine/v1/intents`. The fit of any existing intent is unconfirmed. Either
   pick an existing intent that honestly describes the service or propose a new
   one (`proposeIntent`, $1 bond in test USDC, reviewed by the admin). The example
   YAML uses the placeholder `REPLACE_WITH_CANONICAL_INTENT`.
2. Validation questions. The node builds the validation requests itself from the
   YAML `description`, `intents` and `params`. This handler rejects unknown
   fields and malformed bodies with 4xx, and a 4xx counts as unanswered. If the
   node's generated request does not match the four documented body fields, the
   registration could be rejected. Unknown contracts return a valid 200
   `no_match` or `incompatible`, which is a non-empty structured answer. This
   cannot be tested without a node; the strict schema was kept on purpose.
3. Rate limiting by client address. Behind Telegraph, calls arrive from node
   addresses, so the in-memory limiter is effectively a global limiter. Set
   `limits.rateLimit` to match the traffic or pass `rateLimitKey`.
4. No `auth` block. The service is open and serves only public synthetic
   capsules. Adding auth means installing a key against the slug as described
   on the registration page, which is outside this repository.
5. Own provider, own buyer. The provider and the buying agents are the same
   team. This must be shown as an internal integration and not as independent
   demand (spec 2.3). The handler states this in `/provider/capabilities`.
6. A direct call to a registered miner shows that the call works. It does not
   show that the router selected this miner over others (spec 13.3).
7. This provider is not a Telegraph Evaluator. Evaluators are a separate
   LoRA/safetensors adapter format (spec 13.7).

## Wiring sketch

```ts
import { createServer } from 'node:http';
import { createProviderHandler } from './src/provider.mts';

const handler = createProviderHandler({
  catalog,   // find(query) and contracts(domain) over released public capsules
  verify,    // returns { passed, summary, attestation? } from a separate checker
  limits: { maxBodyBytes: 8192, rateLimit: { windowMs: 60_000, max: 30 } },
  provider: { id: 'collective-provider', operator: 'same-team' },
});
createServer(handler).listen(8080);
```

Public capsules come only from `createPublicRelease` in `src/release.mts`.
