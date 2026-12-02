# Telegraph integration report

Discovery snapshot date: 1 December 2026 (UTC). This report separates three kinds of statements and never mixes them:

- **Documented**: stated on the official pages listed in [Sources](#sources). Not executed by us.
- **Probed live**: observed by `scripts/telegraph-probe.mts` from our environment. Snapshots are in `test/fixtures/telegraph/`.
- **Not verified**: neither probed nor otherwise confirmed. Treat as unknown.

The probe described here made no purchase and sent no POST request, later operator-reported purchase evidence is listed in the [source and evidence history](#source-and-evidence-history)

## 1. Network and endpoints

| Item | Value | Status |
| --- | --- | --- |
| Network | Ethereum Sepolia, chain id `11155111` (testnet) | documented |
| Test asset | Test USDC `0xcc194e1a843B658526D0D5C431f670028582Ae17`, 6 decimals; amounts are in micro-USDC | documented |
| Main contract (Diamond) | `0x72a70e949362670Bf8bceAd24eFC5b8f950aa08b`; replaces `0x3624EB012B5E998BB57B6bE6C9Cfc9c4bc5eb99b` retired on 17 Nov 2026 | documented |
| Node HTTP API | `https://devnode.telegraphprotocol.com`, Engine under `/engine`, Daemon under `/daemon` | documented; `/engine/v1/intents`, `/engine/v1/intents/{name}` and `/api/miners` answered HTTP 200 |
| Account backend (API-key flow) | `https://backend.telegraphprotocol.com` | documented; host reachable, `GET /agent/spend` without a key answered HTTP 401 `{"message":"Unauthorized","statusCode":401}` |
| Docs host | `https://docs.telegraphprotocol.com/` redirects (301) to `https://anjoman.ai/docs` | observed while reading the docs |
| Faucet | `https://anjoman.ai/dashboard/faucet`; one claim per account per 24 h (MCP page); test USDC can also be minted by calling `mint(address,uint256)` on the token (consume-intelligence page) | documented, not verified |
| API keys | `https://anjoman.ai/dashboard/api-keys`; keys start with `anjoman_` (older `tgk_`), shown once | documented |
| Deposit / balance UI | `https://anjoman.ai/dashboard` (website only; keys cannot deposit) | documented |
| Rate limits | 30 requests/min per API key; 10 active keys per account; `POST /engine/v1/ask` default 60 new questions/min | documented; no rate-limit headers were present in the responses we inspected |
| Unit price | about $0.01 per miner whose answer is used | documented; live `min_price_usdc` of `10000` (= $0.01) for every miner sampled in 6 intents, `20000` for some miners of `QUESTION_ANSWERING_GENERAL` |

## 2. Request paths

### 2.1 API-key flow (the one this repository uses)

Documented on the "Use an API Key" page.

- `POST https://backend.telegraphprotocol.com/agent/chat`, headers `Authorization: Bearer <key>` and `Content-Type: application/json`.
- Body: `message` (required, 1 to 2000 characters), `stream` (`false` for one JSON reply), optional `maxSpendUsd` (cap, at most 100; a call that would exceed it is not made), optional `intent` plus `params`, optional `conversationId`.
- Success (HTTP 200): `{conversationId, jobId, messageId, answer, status, sources, files, costUsd}` with `status` one of `complete`, `partial`, `failed`, `unsupported`.
- Long call (about 80 s): HTTP 202 `{status:"running", jobId, conversationId}`. Poll `GET /agent/jobs/{jobId}` until `status` is no longer `running`; the page says it returns `status`, `outcome`, `costUsd`, `startedAt`, `finishedAt` and `answer` once present (no JSON example is given).
- Read-only accounting calls with the same key: `GET /agent/spend?from&to&limit` (jobs and costs), `GET /engine/escrow/balance` (`effectiveBalance`, `escrowBalance`, `unbilled`, `withdrawal`), `GET /agent/jobs/{id}`, `GET /agent/conversations`, `GET /agent/payment-methods`.
- Default payment source is escrow. Charges are deducted when the epoch closes; the testnet epoch is 3 hours (MCP and addresses pages).
- Errors: 401 key rejected, 403 endpoint not allowed for keys, 400 insufficient balance or invalid body, 409 conversation busy, 429 rate limit.

### 2.2 Wallet flows (not used by this repository)

- x402 (`POST /engine/v1/ask`): first answer is HTTP 402 with a base64 `PAYMENT-REQUIRED` header; the client resends with `PAYMENT-SIGNATURE`. Success carries `PAYMENT-RESPONSE` and `X-TELEGRAPH-RECEIPT` (base64 JSON: `receipt_hash`, `rail`, `payer`, `miner`, `intent`, `amount_uusdc`, `epoch_id`, `settlement`, `chain`, `tx_hash`, `timestamp`). Key on `receipt_hash`, not `tx_hash`. Documented, not verified.
- Escrow wallet flow: request signed with EIP-191, sent in `X-PAYMENT`; receipt in `X-PAYMENT-RESPONSE`, no per-request `tx_hash`; later check `GET /v1/blocks/{epochId}/deliveries/{receiptHash}` (404 until the epoch block is recorded, about three hours). Documented, not verified.
- Evidence handle common to Engine calls: `signal_hash` in the response, readable with `GET /engine/v1/signal/{hash}` (documented as free; for requests made by users it also shows the paying wallet, so the probe records only the JSON shape of that answer).

## 3. Discovery results (probed live)

Probe run: started `2026-12-01T17:05:24Z`, finished `2026-12-01T17:05:37Z`, 15 GET requests, all answered, none redirected. Manifest with per-request status, server date and sha256 of each raw body: `test/fixtures/telegraph/manifest.json`.

- `GET /engine/v1/intents` returned `{canonical_on_chain:136, count:136, intents:[...], with_miners}`. Every listed intent had `canonical: true` and `miner_count > 0`. By class and state: 102 judgment `active`, 22 judgment `registered`, 8 deterministic `active`, 4 hybrid `active`.
- `QUESTION_ANSWERING` (the name used in earlier planning) is **not in the list**. `GET /engine/v1/intents/QUESTION_ANSWERING` answers HTTP 200 with `prefix: true`, `miner_count: 0`, `request: null`, `response: null`, `children: ["QUESTION_ANSWERING_GENERAL"]`.
- `QUESTION_ANSWERING_GENERAL` is listed, canonical, 17 miners, but its state is `registered` and it publishes **no request or response schema** (`request: null`, `response: null`, `onchain.reason: "the intent has no response format"`). It cannot be used with a typed `intent` plus `params` request.
- Intents that publish a schema and are `active`: `CHAT_COMPLETION_GENERAL` (param `message`, 20 miners), `TASK_COMPLETION_GENERAL` (`task`, 17), `RESEARCH_QUERY_GENERAL` (`question`, 33), `TELEGRAPH_KNOWLEDGE_GENERAL` (`question`, 16), `CRYPTO_PRICE_USD` (`symbol`, 65). Detail shape: `request.params` is an array of `{name, type, required, description}`, `response.fields` is an array of field descriptors.
- Prices: `min_price_usdc` from `GET /api/miners?intent=...` (the docs say to ignore `cost_per_call`; the intent detail shows `"0.00"` for every miner, which would be misleading).

Fields kept in snapshots are listed in the sanitizer functions of `scripts/telegraph-probe.mts`. Third-party miner descriptions, base URLs, wallet addresses and evaluator package URLs are dropped. The sha256 in each snapshot is over the raw, unsanitized body, so a later re-run can detect drift.

## 4. What the code assumes, against documents and snapshots

| Assumption in code | Documented | Probed live |
| --- | --- | --- |
| `discover`: list is `{intents:[...]}` or an array | object with `intents` | confirmed (object with `intents`) |
| `intent_name`, `canonical`, `miner_count` on list items | yes | confirmed; but every item is canonical with miners, so these two checks never exclude anything. `lifecycle_state` is the field that separates `active` from `registered` |
| detail has `request.params`, `response.fields`, `miner_count` | for intents with a published schema | confirmed for typed intents; `null` for `QUESTION_ANSWERING_GENERAL`, so discovery correctly fails closed |
| `POST /agent/chat` with `{message, stream:false, maxSpendUsd}`, Bearer key | yes | host reachable only; the POST itself was never sent |
| response `{status, jobId, answer, costUsd}` and `GET /agent/jobs/{id}` | yes; job response also carries `outcome`, `startedAt`, `finishedAt` | not verified |

## 5. Known discrepancies in the documentation

1. The API-key page says an empty balance returns HTTP 400 with nothing charged, and also that an empty balance is not an HTTP error but produces `status: "failed"`. The two statements may refer to different endpoints; not resolved.
2. Receipt header names differ by rail: x402 uses `PAYMENT-REQUIRED`, `PAYMENT-SIGNATURE`, `PAYMENT-RESPONSE`, `X-TELEGRAPH-RECEIPT`; escrow uses `X-PAYMENT` and `X-PAYMENT-RESPONSE`. The API-key page documents no receipt header at all, only `costUsd`, `jobId` and spend listings.
3. The V2 changelog says x402 uses Circle USDC on Base Sepolia and Solana Devnet, while the x402 page also lists Ethereum Sepolia test USDC and says only that network credits unused budget to escrow.
4. The faucet is described both as a per-account claim every 24 h and as a public `mint` on the token contract.
5. Mission and planning names are not canonical intent ids: `QUESTION_ANSWERING` is a prefix, not an askable intent (probed live).
6. `cost_per_call` in miner records is not the price; `min_price_usdc` is (docs and live agree).
7. Escrow accounting is batched per epoch, so the ledger entry for a purchase made now is not expected for about three hours; this limits what can be confirmed before a same-day deadline.
8. Bond token: the V2 changelog mentions a different bond token from the registration page; only the registration page (test USDC) was consulted for this report. Not relevant to the buyer flow.

## 6. Mocked and not implemented

- All unit tests use injected fake fetches; no test performs a network call. `test/telegraph-probe.test.mts` checks the probe (host allowlist, redirect refusal, GET-only, sanitization) and replays the committed snapshots through the existing `discover`.
- The x402 and wallet-escrow rails are not implemented here.
- Miner registration and a direct call to our own provider: not done, not verified.
- Settlement of the paid request: `settlement` is recorded as `unverified` by `scripts/live.mts` until a spend listing or ledger entry is attached.

## 7. Historical planned procedure for one paid test request

This was the planned runbook before a paid request was recorded, treat its steps as historical context, do not repeat a purchase to reproduce the saved result

The operator performs the human steps; none of them is automated by this repository. The request cap keeps the spend bounded; units below are micro-USDC (1 000 000 = $1.00 test USDC).

1. Sign in at `https://anjoman.ai` (email, Google or wallet), claim test USDC at the faucet page, deposit into escrow from the website, create an API key on the API keys page. Store the key in an environment variable; never in a file, a shell history line shown on screen, or this repository.
2. Re-run discovery from the machine that will pay and compare with the committed snapshots:
   ```
   node scripts/telegraph-probe.mts ./probe-now
   ```
   Check that the manifest shows HTTP 200 for `intents.json` and that the raw sha256 values are as expected or that you accept the drift.
3. Record the balance before the request (key required, shape only is written to disk):
   ```
   TELEGRAPH_API_KEY=... node scripts/telegraph-probe.mts ./probe-before --authenticated
   ```
   Read the numeric balance in the Anjoman dashboard as well; the probe stores shapes, not values.
4. Run the purchase with an explicit total and per-request cap. The documentation warns that caps below roughly $0.30 can stop multi-step requests early, so use 300000 for both:
   ```
   TELEGRAPH_API_KEY=... node scripts/live.mts request OPERATION_ID ./journal 300000 300000
   ```
   The journal is written before the request is sent. A repeated command with the same `OPERATION_ID`, text and cap returns the stored result and does not pay again.
5. If the command ends with state `unknown` or `running`, do not repeat it. Reconcile instead (read-only):
   ```
   TELEGRAPH_API_KEY=... node scripts/live.mts reconcile OPERATION_ID ./journal 300000
   ```
6. After the epoch closes (about three hours on testnet), compare the Anjoman job list and spend listing with the journal entry (`jobId`, cost) and the balance before and after. Attach screenshots of the dashboard Jobs page and the `GET /agent/spend` shape file.

## 8. Evidence planned for the paid test

The following describes the planned artifacts, the recorded test now has separate examples linked in the [source and evidence history](#source-and-evidence-history)

Produced by `scripts/live.mts`:

- `JOURNAL_DIR/operations.json`: operation id, request sha256, reserved cap, HTTP status, `jobId`, and the parsed provider response (`status`, `answer`, `costUsd`).
- `JOURNAL_DIR/OPERATION_ID-verified.json`: local verification of the returned procedure, with provider evidence `{operation_id, job_id, request_hash, reported_cost_usd, source, settlement:"unverified"}`.

Not produced by the API-key flow: a transaction hash, `receipt_hash` or `signal_hash`; none is documented for that path. `costUsd` is provider-reported, not independently confirmed. Independent confirmation can come only from the account's spend listing, escrow balance change and dashboard job record. A purchase is described as confirmed only when one of those matches the journal entry.

## 9. Not verified by the discovery probe

- Authenticated API behavior was not verified by this discovery probe, later recorded operator exports do not independently authenticate provider-side responses.
- The 202 body, the job `status` and `outcome` vocabulary, and whether `answer` is plain JSON or prose with commentary.
- Faucet behavior, deposit time, and the Anjoman account requirements.
- Whether a free-form procedure request through `/agent/chat` is routed to a miner that returns a usable structured answer.
- Settlement of any payment.
- Miner registration and a direct call to our own provider.

During exploration one CORS preflight (`OPTIONS`) was also sent to `https://backend.telegraphprotocol.com/agent/chat`; it answered 204 and carries no request body or cost. The probe sent no POST, PUT or DELETE request.

## 10. Source and evidence history

This matrix keeps protocol documentation, network probes, operator exports and local execution checks separate

| Record | Source and date | Supports | Does not establish |
| --- | --- | --- | --- |
| Documented API contract | Official Anjoman pages in [Sources](#sources), consulted 1 December 2026 | Published endpoint shapes, account flow and stated limits | That the implementation was called or that a request completed |
| Discovery probe | `test/fixtures/telegraph/manifest.json` and snapshots, GET probe on 1 December 2026 at 17:05 UTC | The saved responses, status codes and hashes from the allowlisted discovery endpoints | Authenticated purchase behavior, later API state or settlement |
| Recorded purchase answer | [`examples/telegraph-purchase.json`](../examples/telegraph-purchase.json) and [`examples/telegraph-purchased-run.json`](../examples/telegraph-purchased-run.json), operator exports recorded on 1 December 2026 | The retained answer and hashes, reported operation and job identifiers, and the local A/B synthetic execution report | Independent provider identity, a provider receipt, settlement, or cost when `reported_cost_usd` is `null` |
| Offline evidence check | `node scripts/verify-evidence.mts FILE.json` and the local synthetic replay described in [DEVELOP.md](../DEVELOP.md#reproduce-with-new-input) | Internal signature consistency and whether the unchanged parsed procedure passes the current synthetic checker on a new input | Permission to execute the historical capsule, independent operator verification or live network behavior |
| Accounting supplement | `node scripts/refresh-accounting.mts OPERATION_ID JOURNAL_DIR`, authenticated GET only | A timestamped provider-reported job observation bound to the local operation and job | Settlement, ledger confirmation, or an independently authenticated provider receipt |

The hosted viewer opens the recorded run and does not execute agents or make a current purchase

The historical answer can be checked as evidence after its original capsule expires, reuse requires parsing the unchanged answer and issuing a new locally checked capsule for the current input and contract

An unknown cost remains unknown and is never represented as zero

The observed testnet label comes from the operator export, no independent provider identity or network attestation is claimed

## Sources

- https://anjoman.ai/docs/using/consume-intelligence
- https://anjoman.ai/docs/using/intent-schema
- https://anjoman.ai/docs/using/engine-ask
- https://anjoman.ai/docs/using/inference-paths
- https://anjoman.ai/docs/using/api-keys
- https://anjoman.ai/docs/using/x402-inference
- https://anjoman.ai/docs/using/escrow-inference
- https://anjoman.ai/docs/using/daemon-signals
- https://anjoman.ai/docs/using/mcp-server
- https://anjoman.ai/docs/using/anjoman-skill
- https://anjoman.ai/docs/whats-new-v2
- https://anjoman.ai/docs/protocol/addresses-and-params
- https://anjoman.ai/docs/miners/miner-registration
- https://hackathon.telegraphprotocol.com/rules
