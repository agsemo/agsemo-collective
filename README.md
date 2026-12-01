# agsemo collective: verified procedure transfer

A local prototype for passing signed, bounded procedures between software agents

The demo verifies an inventory procedure on one dataset, publishes a signed capsule, then executes the same procedure against different records and pagination boundaries

## Run

Requires Node.js 24 or later, TypeScript and Node types are installed as development dependencies

```sh
npm ci
npm run typecheck
npm test
npm start
```

Open `http://127.0.0.1:3000`, select Run scenario, then inspect or export the evidence

The console opens on a labelled synthetic sample, Run scenario replaces it with a fresh local run from `POST /api/scenario`

## Evidence export and static viewer

[Open the hosted evidence viewer](https://agsemo-collective.web.app/), it displays labelled sample data and inspects local reports without running agents or uploading the selected file

```sh
node scripts/export-scenario.mts evidence-bundle
npm run build
node scripts/stage-viewer.mts viewer-dist
```

Both commands require a new output directory and never replace an existing bundle

The evidence bundle contains a freshly executed scripted scenario, a fixed dataset seed and a SHA-256 manifest, source revision and worktree status are recorded, fresh keys and timestamps differ between runs

Serve `viewer-dist` at the root of a static site or under a directory path, its Run button is disabled and local evidence imports remain in the browser, missing or unknown deployment modes also disable execution

`firebase.json` provides static hosting headers and publishes only `viewer-dist`, the hosted viewer uses the dedicated `agsemo-collective` project without linked billing

After staging a fresh build, deploy with `firebase deploy --only hosting --project agsemo-collective --non-interactive`, no backend, worker or database is published by this command

The [GitHub Pages viewer](https://agsemo.github.io/agsemo-collective/) remains an alternate deployment, each site records its own source revision in `deployment.json`

For GitHub Pages, select GitHub Actions as the repository publishing source and manually run [Deploy evidence viewer](.github/workflows/viewer-pages.yml) from `main`, the workflow follows the [GitHub Pages workflow contract](https://docs.github.com/en/pages/getting-started-with-github-pages/using-custom-workflows-with-github-pages), builds only the staged viewer and does not run on push

The staged document carries a CSP that blocks script connections and a no-referrer policy, HTTP-only headers such as [frame-ancestors](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/frame-ancestors) still depend on the host, a Pages deployment does not inherit the Firebase HTTP header configuration

No backend, model calls, payments or database are deployed by this workflow

The Node server defaults to local execution, `COLLECTIVE_MODE=viewer` changes the UI only and is not server authorization, the legacy demo endpoints must remain restricted to synthetic deployments without payment credentials

## Scenario

One run covers three same-operator roles on synthetic inventory data

- Agent A explores contract v1, the isolated checker verifies the procedure on a held-out dataset and a signed capsule is published
- Agent B starts with empty memory and different records, selects reuse and returns the exact expected records
- Agent C works against contract v2, the v1 capsule is excluded before execution and C explores instead
- A hostile capsule is quarantined, the v1 capsule is then revoked and a repeated B task is blocked

The six views show the task timeline with decision reasons, capsule evidence levels, the transfer comparison, budget and purchase evidence, the conflict and revocation queue, and release gates with the benchmark summary

No purchase is attempted in the local scenario, the budget view stays empty until a live request is reconciled

## Benchmark

```sh
node scripts/benchmark.mts
```

Four arms solve 30 held-out synthetic tasks in three families with the same tools and call budget: no memory, unverified text memory, verified capsules and a no-provenance ablation

With seed 1 the verified-capsule arm keeps success at 1.00 with 196 connector calls against 238 for no memory and has no stale executions, break-even is about 28 reuses once authoring and verification are counted

Text memory and the ablation fail all 10 schema-drift tasks, their negative transfer rate is 0.33

Solvers are scripted, one operator ran every arm, the success difference has no discordant pairs so no significance is claimed

Inspect saved evidence loads a local JSON file up to 2 MB without uploading it, imported results are unverified claims until checked with the offline verifier

## What the demo checks

- Exact inventory records, including record contents and duplicates
- Signed capsule retrieval within the demo tenant
- Rejection of an incompatible contract version
- Rejection of an operation outside the connector registry
- Removal from retrieval after capsule revocation

## Current limits

The built-in procedure is authored in code, local model proposal experiments are available but successful discovery and a fair model baseline remain unverified

A and B are roles operated by the same team, all inventory data and outcome evidence are synthetic

The default demo uses ephemeral memory, setting `DATABASE_URL` enables PostgreSQL persistence for signed capsules, outcomes and revocations

The application role must not be a superuser or bypass RLS, production authentication remains unfinished

The Telegraph module contains discovery and budget primitives, a live paid request and its contribution to task completion remain unverified

The HTTP server binds to loopback by default and exposes only the synthetic demonstration, do not expose it as a production service

## Autonomous acquisition

One command lets the selection policy decide, makes at most one capped purchase, waits for the answer, verifies the procedure and passes it from A to B on changed data

```sh
node scripts/autonomous.mts run trial-2 /tmp/collective-journal TOTAL_MICRO_USDC REQUEST_MICRO_USDC
node scripts/autonomous.mts run trial-2 /tmp/collective-journal TOTAL_MICRO_USDC REQUEST_MICRO_USDC --network=testnet --confirm-spend
```

The first command only prints the decision, it needs no key and writes nothing, the second can spend and requires `TELEGRAPH_API_KEY`, the operator chooses the budget and approves spending with `--confirm-spend`

`COLLECTIVE_KILL_SWITCH=1` blocks the purchase, `--network=testnet` is a label supplied by the operator and does not select a network

The request uses a flat format with one instruction per line, `--format=json` selects the earlier JSON format, invalid answers are rejected and never repaired

If an answer is still pending, run the same command again with the same ID, the existing job is checked with GET requests only, an operation without a job ID stays unresolved and is never bought again

`used_purchased_content` is true only when the delivered procedure passes every check, after a rejection the built-in procedure runs as a separate control and does not count as use

These paths are tested with a simulated provider, this command has not made a live purchase yet

`node scripts/export-purchase.mts ID JOURNAL_DIR OUTPUT_FILE [NETWORK_LABEL]` exports a sanitized journal record offline, read the file before sharing it

## Live procedure proposal

The [Anjoman API key flow](https://anjoman.ai/docs/using/api-keys) supports a per-message spending cap, configure `TELEGRAPH_API_KEY` in the local environment and keep the journal outside the repository

Amounts below are integer micro-USDC, choose an authorized total and per-request budget before running

```sh
node scripts/live.mts request trial-1 /tmp/collective-journal TOTAL_MICRO_USDC REQUEST_MICRO_USDC
node scripts/live.mts reconcile trial-1 /tmp/collective-journal TOTAL_MICRO_USDC
```

A completed answer must parse as a bounded procedure and pass local transfer verification before a verified report is written

Evaluate an already delivered complete answer from its existing journal without an API key or any network request

```sh
node scripts/live.mts evaluate trial-1 /tmp/collective-journal TOTAL_MICRO_USDC
```

A rejected answer produces `ID-rejected.json` and exit code 1, the record includes the failure phase, operation/job binding and answer digest, parsing or DSL rejection records zero connector calls, later execution failures leave the call count unknown

Delivery and financial state remain unchanged, evidence files are created without overwriting existing files, retain a rejected result and do not repeat a purchase to replace it

Unknown outcomes keep their full reservation, rerunning the same operation returns its stored state without another purchase

A stale journal lock requires manual inspection of the original process before removal, API delivery and reported cost do not prove settlement finality

## PostgreSQL checks

Use a dedicated disposable PostgreSQL 17 database for integration tests, the test creates a restricted application role and applies [the memory migration](migrations/001_memory.sql)

```sh
COLLECTIVE_TEST_DATABASE_URL=postgresql://USER:PASSWORD@127.0.0.1:PORT/DATABASE npm run test:db
```

Repository commit checks require this variable, the integration test verifies cross-tenant rejection, immutable payloads, persisted revocation and the database-backed demo

For the running app, apply the migration with an administrative connection and grant the application role SELECT, INSERT and UPDATE on the tables, use that restricted role in `DATABASE_URL`

The local demo uses a fixed synthetic tenant, it does not expose a production identity or authorization API

Apply all SQL migrations in filename order before using outbox delivery

`MemoryStorage.search` revalidates stored signatures and attestations against the supplied trusted key registry, expired and revoked capsules are excluded

Capsule publication, listing, revocation and outcome recording require both tenant and collective access, a capsule ID cannot acquire versions belonging to a different collective

The lower-level transaction and outbox methods are trusted tenant-worker primitives, they must not be exposed directly to untrusted clients

### Operator-configured trust for memory search

`scripts/search-memory.mts` loads an operator-managed allowlist of public Ed25519 SPKI keys for each search, keys embedded in capsules or reports are never added to it

Keep the file under operator control and outside the repository, the loader uses the `synthetic` evidence mode

The JSON schema is:

```json
{
  "version": 1,
  "authors": {
    "author-id": "-----BEGIN PUBLIC KEY-----\n<base64 SPKI public key>\n-----END PUBLIC KEY-----"
  },
  "checkers": {
    "checker-id": "-----BEGIN PUBLIC KEY-----\n<base64 SPKI public key>\n-----END PUBLIC KEY-----"
  },
  "revoked": ["retired-key-id"]
}
```

Replace the placeholders with public Ed25519 SPKI PEM values, author and checker IDs must be unique and the same public key cannot appear under multiple IDs

The loader rejects private keys, other key types, duplicate fields or IDs, malformed JSON and unknown fields, a revoked author or checker key prevents capsule retrieval

The context file must contain `domain`, `contract_digest`, `contract_version`, `runner_fingerprint` and `capability_fingerprint`, with optional `read_write_class` and `conditions`, use the environment required by the intended task

The CLI returns matching signed capsules and does not execute them, operator-configured trust does not establish independent operators or measured model benefit

Run an operator search with a context JSON file:

```sh
DATABASE_URL=postgresql://USER:PASSWORD@127.0.0.1:PORT/DATABASE \
TRUST_CONFIG_PATH=/secure/operator/memory-trust.json \
MEMORY_TENANT=tenant-a MEMORY_COLLECTIVE=inventory-team \
node scripts/search-memory.mts context.json
```

### Durable publication and revocation notifications

Apply migration `006_outbox_inbox.sql` and grant the restricted application role access to its table, then start the tenant worker using operator-owned configuration:

```sh
DATABASE_URL=postgresql://USER:PASSWORD@127.0.0.1:PORT/DATABASE \
MEMORY_TENANT=tenant-a node scripts/outbox-worker.mts
```

The worker polls continuously, `OUTBOX_POLL_MS` defaults to 1000 and accepts 50 through 60000, `OUTBOX_BATCH_SIZE` defaults to 20 and accepts 1 through 100

The consumer resolves the collective from the stored capsule version, writes a deduplicated notification and acknowledges its unexpired lease in one transaction, stale leases cannot create notifications

Inspect the latest 100 notifications for an operator-selected collective:

```sh
DATABASE_URL=postgresql://USER:PASSWORD@127.0.0.1:PORT/DATABASE \
MEMORY_TENANT=tenant-a MEMORY_COLLECTIVE=inventory-team \
node scripts/read-notifications.mts
```

The inbox enforces tenant and collective RLS, `SIGINT` and `SIGTERM` stop the worker after its current batch and close the connection pool, a restarted worker resumes pending events

This is a durable notification feed, consumers must read it and apply their own invalidation policy, it does not prove that connected clients have acted or cancel already-running work

Unknown or invalid events remain pending and count as failures, retries use the existing 30-second outbox lease, no dead-letter policy or external delivery is implemented

The lower-level `dispatchEvents` callback API remains available, its external consumers must deduplicate by `event_id` because handling and acknowledgement are separate operations

## Verify an exported report

```sh
node scripts/verify-evidence.mts REPORT.json
```

The offline check verifies the capsule and checker signatures and compares A/B outputs with the included synthetic inputs

Embedded keys prove internal consistency only, an external verifier still needs a trusted key registry to establish identity

This command does not prove a live purchase, settlement, benchmark benefit or the runtime rejection gates

## Scoped task API

Set `AUTH_CONFIG_PATH` to a private JSON file outside the repository containing an array of credentials with `token`, `expiresAt` and `principal` fields

Each principal has `tenant`, `collective`, `agent` and a `scopes` array containing `tasks:read` or `tasks:write`, tokens must contain at least 24 characters

`POST /v1/tasks` accepts `{"kind":"inventory-transfer"}` with a bearer credential and `Idempotency-Key`, it returns `202` with operation and task IDs

Read progress through `GET /v1/operations/{id}` or `GET /v1/tasks/{id}`, another tenant or collective receives `404`

With `DATABASE_URL`, task operations, results and idempotency keys are stored in PostgreSQL, repeated submissions recover the existing operation after restart

Apply all migrations including `005_task_leases.sql`, then run a separate worker with the same restricted database role and server-owned credential file

```sh
node scripts/task-worker.mts
```

The API only queues durable operations, the worker polls configured scopes and recovers expired execution leases without another browser request, expired credentials cannot claim new work

A fencing token prevents an old worker from publishing a result after its lease expires, synthetic inventory tasks have bounded retries, this does not provide exactly-once external side effects or authorize payment retries

`TASK_WORKER_POLL_MS`, `TASK_WORKER_LEASE_SECONDS` and `TASK_WORKER_MAX_ATTEMPTS` configure polling and recovery limits, defaults are 1000 ms, 30 seconds and three attempts

Without `DATABASE_URL`, task operations remain ephemeral, paid acquisition always uses its separate durable journal

## Supplied model procedure

[The example procedure](examples/model-procedure.json) was returned unchanged by a fresh Jon agent in this Codex session after receiving the public DSL and inventory contract, no reference solution or transfer results were supplied to that author

The configured agent profile is Jon, the served model identity, generation token count and generation cost were not independently recorded, this is separate from the local Ollama experiments

```sh
node scripts/evaluate-proposal.mts examples/model-procedure.json supplied-evaluation
node scripts/verify-evidence.mts supplied-evaluation/transfer.json
node scripts/transfer-suite.mts examples/model-procedure.json supplied-transfer.json
```

The frozen procedure passed the author check, the signed A-to-B transfer and 30 deterministic synthetic cases from the public generator, the empty-result negative control passed zero of those 30 cases

The transfer suite uses the same default execution budgets as author evaluation, an earlier 100-call policy rejected this procedure before execution because its declared worst-case budget is 101 calls, both outcomes are retained in the experiment record

This establishes execution of one model-supplied procedure on changed data, it does not establish a model baseline advantage, independent operator trust, secret holdout performance or a paid Telegraph contribution

## Local model experiment

An already installed Ollama model can propose a procedure without receiving the reference implementation or held-out inventory rows

```sh
node scripts/model-proposal.mts /tmp/collective-proposal
```

The default model is `qwen2.5-coder:7b`, override it with `COLLECTIVE_LOCAL_MODEL`, the script does not download models

Use a new output directory for each experiment, existing directories are rejected so prior evidence is not overwritten

`COLLECTIVE_MODEL_THINKING=true` or `false` explicitly selects the model thinking mode when supported, omitting it keeps the model default, the choice is recorded in every request

By default up to three attempts receive author-runtime errors, `COLLECTIVE_AUTHOR_ATTEMPTS` permits a declared budget from one to eight attempts, each request, attempt budget, installed model digest, response and token count is retained, no transfer feedback enters the repair loop

`COLLECTIVE_GENERATION_FORMAT=json` selects JSON-only generation instead of the default schema grammar, the chosen format is recorded in each request

`COLLECTIVE_MODEL_API=chat` uses the [Ollama chat API](https://docs.ollama.com/api/chat) with separate system, task, previous-answer and repair-feedback messages, the default `generate` mode uses one prompt

Generation uses the [Ollama generate API](https://docs.ollama.com/api/generate)

A successful local run does not satisfy the live Telegraph purchase gate and does not establish a paired model benchmark result

## Frozen transfer suite

```sh
node scripts/transfer-suite.mts /tmp/collective-proposal/proposal.json /tmp/collective-transfer-suite.json
```

This evaluates the frozen procedure on 30 deterministic synthetic cases with different categories and pagination boundaries, failures retain connector call counts

The optional third argument sets the tool-call limit from 1 to 1000, default 1000, the chosen limit is recorded in the report

To reproduce the supplied example's strict-budget rejection and aligned-budget result, use two new output files:

```sh
node scripts/transfer-suite.mts examples/model-procedure.json /tmp/transfer-budget-100.json 100
node scripts/transfer-suite.mts examples/model-procedure.json /tmp/transfer-budget-1000.json 1000
```

At 100 the unchanged procedure is rejected on all 30 cases before connector calls because its declared static call bound is 101, at 1000 it passes all 30 cases

The command writes a report even when cases fail, inspect `successes`, `total`, `execution_limits` and each case error, existing output files are never overwritten

The public fixture generator is not a secret benchmark, this check does not measure a model baseline or generalization to other task families

## Durable provenance graphs

Apply `migrations/004_provenance.sql` and grant the restricted application role access to its four provenance tables

`ProvenanceStorage.load(access)` restores a tenant-and-collective graph through the graph validator, `save(access, graph, expectedRevision)` atomically creates the next snapshot

A stale revision fails instead of overwriting another writer, completed snapshots cannot be changed or extended, stored rows are validated again when loaded

`runScenario` accepts an optional trusted `access` scope and `provenanceStorage` adapter, each run reads the current head revision, builds a fresh graph and saves it after all scenario work is complete

Earlier snapshots remain immutable and are not merged into the new run, restored dependency edges support the same revocation fan-out calculation

A stale revision or database error rejects the scenario call without returning a success report

The export CLI enables completed-run persistence when all three variables are set, a partial configuration is rejected and an absent configuration stays ephemeral

```sh
SCENARIO_DATABASE_URL=postgresql://USER:PASSWORD@127.0.0.1:PORT/DATABASE \
MEMORY_TENANT=tenant-a MEMORY_COLLECTIVE=inventory-team \
node scripts/export-scenario.mts evidence-bundle
```

Apply the SQL migrations and grant the restricted application role access before enabling this option

The export CLI uses `ScenarioStorage` and migration `007_scenario_runs.sql` to commit signed capsules, their full lifecycle records, A/B/C outcomes, publication and revocation outbox events, the graph revision and the final report in one transaction

A revision conflict or failed final report insert rolls back every database record from that run, the scenario does not return a successful durable report

`ScenarioStorage.getRun(access, runId)` reads the saved report after restart under tenant and collective RLS, completed run records are immutable

Public verification keys are retained per capsule for later inspection, private keys are never stored and embedded keys do not become an operator trust registry automatically

`runScenario({scenarioStorage, access})` selects this atomic mode, it cannot be combined with the graph-only `provenanceStorage` option

Each completed run has fresh capsule IDs and a fresh graph, this persists the finished result rather than resuming intermediate execution or establishing accumulated learning

The local `/api/scenario` route remains ephemeral, use the configured export CLI to select completed-run persistence

A failure writing exported files after the database commit does not undo that commit, the exporter prints `persisted_run_id` before writing files

Read the stored report without executing the scenario again:

```sh
SCENARIO_DATABASE_URL=postgresql://USER:PASSWORD@127.0.0.1:PORT/DATABASE \
MEMORY_TENANT=tenant-a MEMORY_COLLECTIVE=inventory-team \
node scripts/read-scenario.mts RUN_ID
```

A missing run and a run in another scope both fail as not found

The fixture connectors make no external inventory or payment calls, provenance persistence connects to PostgreSQL

## Local paired recipient pilot

Run a small comparison against an already installed local Ollama model, no model is downloaded and no Telegraph request is made:

```sh
COLLECTIVE_LOCAL_MODEL=qwen2.5-coder:7b node scripts/model-pair.mts recipient-pilot 3
```

The output directory must be new, three pairs allow at most six generation requests, each arm gets one fresh chat request with the same model, public contract, generation budget and runtime limits

The only prompt difference is the frozen previously verified procedure supplied to the with-capsule arm, neither arm receives source rows or oracle feedback, arm order alternates and failures are not repaired

Requests, raw responses, local model metadata, token counters, timing, execution results and the author-check artifact are retained, an uncertain request outcome stops the pilot without retry

The report compares recipient generation on one public cursor-pagination fixture family, it is not the multi-family scripted benchmark or a complete model evaluation gate

Original generation cost for the supplied native-agent procedure is unknown, recipient tokens and timing do not establish total monetary savings, cold-start and amortized costs remain unknown
