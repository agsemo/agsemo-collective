# Development and operations

## Local checks

Requires Node.js 24 or later

```sh
npm ci
npm run check
npm test
npm start
```

`npm run check` runs TypeScript checks and builds the browser assets

`npm test` builds first, then runs the unit and route tests

`npm start` serves the local synthetic app on `127.0.0.1:3000` by default

It runs `npm run build` first

Set `HOST` or `PORT` only when needed

`COLLECTIVE_MODE=viewer` changes the page mode only and does not authorize or disable server endpoints

Keep the local server restricted to synthetic use

## PostgreSQL integration tests

Use a dedicated disposable PostgreSQL 17 database
The test suite applies migrations and creates restricted application roles, so the connection must have administrative privileges
Do not point it at a shared or valuable database

Example local container, bound only to loopback:

```sh
docker run --name collective-dev-postgres \
  -e POSTGRES_PASSWORD=dev-only \
  -e POSTGRES_DB=collective_test \
  -p 127.0.0.1:55432:5432 \
  -d postgres:17
```

Choose a free local port if `55432` is already in use
Run the tests with the administrative connection:

```sh
COLLECTIVE_TEST_DATABASE_URL=postgresql://postgres:dev-only@127.0.0.1:55432/collective_test npm run test:db
```

The integration tests create restricted roles, apply the migrations they need, and exercise tenant isolation, immutable records, durable tasks and scenario storage
No paid API or model keys are used
Remove the disposable container after the test run with `docker rm -f collective-dev-postgres`

## Viewer build and local deployment

The static viewer is a separate build from the local application server
Build assets, then stage them into a new output directory:

```sh
npm run build
node scripts/stage-viewer.mts viewer-dist
```

`viewer-dist` must not already exist

The staging script writes only its fixed viewer files and a `deployment.json` manifest with the source revision and asset hashes

To rebuild, remove only the generated `viewer-dist` directory, then run the commands again

Do not use a broad cleanup command

The hosted Firebase viewer serves this static bundle only
It has no application backend, worker or database
A manual Firebase CLI deployment, when needed, is:

```sh
npm run build
node scripts/stage-viewer.mts viewer-dist
firebase deploy --only hosting --project agsemo-collective --non-interactive
```

This targets the configured `agsemo-collective` Firebase project
No billing is linked
Confirm the active Firebase CLI account and project before deployment

### Tagged GitHub Actions release

The Firebase release workflow is at `.github/workflows/viewer-firebase.yml`
The release tag format is `v1.0.0-alpha.N`, created from `main`
The workflow rejects other tag formats and commits outside main, the deployment environment and cloud identity also restrict releases to this tag family
The workflow tests and stages the viewer, then deploys Firebase Hosting only using GitHub Actions OIDC
Configure these repository variables:

- `FIREBASE_PROJECT_ID`
- `FIREBASE_WORKLOAD_IDENTITY_PROVIDER`
- `FIREBASE_SERVICE_ACCOUNT`

Current OIDC configuration uses provider `projects/902105900615/locations/global/workloadIdentityPools/github-actions/providers/github` and service account `github-viewer-deploy@agsemo-collective.iam.gserviceaccount.com`
The deploy account has Firebase Hosting administration access; billing is not enabled for the project

The workflow uses OIDC and does not use service-account key files
To release after the tagged commit is on `main`, fetch the current branch and create a new annotated tag:

```sh
git switch main
git pull --ff-only origin main
git tag -a v1.0.0-alpha.0 -m "Deploy evidence viewer 1.0.0-alpha.0"
git push origin v1.0.0-alpha.0
```

Start at 1.0.0-alpha.0 and increment N by one for each release
Before a later release, update package.json and package-lock.json with `npm version 1.0.0-alpha.1 --no-git-tag-version`, commit and push that change, then tag the same version
The workflow rejects a tag whose version differs from package.json
GitHub Actions tests and deploys only the viewer when the release tag is pushed
GitHub Pages has a separate, optional manual workflow at `.github/workflows/viewer-pages.yml`; it is not part of Firebase releases

To roll back, restore the desired viewer changes on main, increment the alpha version, commit and push, then create the matching new tag
Do not tag an old package version with a new release number, the workflow rejects that mismatch
Keep release tags immutable
Check the completed run in [GitHub Actions](https://github.com/agsemo/agsemo-collective/actions/workflows/viewer-firebase.yml)

The deploy job checks the published manifest revision and every asset hash
The page footer links to GitHub and shows the release version plus commit SHA from the built page
Open [deployment.json](https://agsemo-collective.web.app/deployment.json) for the full source revision and release tag

## PostgreSQL-backed app operations

The local demo uses ephemeral in-memory storage unless `DATABASE_URL` is set
For persistence, use PostgreSQL and a restricted application role, never a superuser or `BYPASSRLS` role
Apply all SQL migrations in filename order with an administrative connection and grant the application role only the required table access
Set `DATABASE_URL` to the restricted role's connection string

For durable task operations, configure a private `AUTH_CONFIG_PATH` JSON file outside the repository
It contains an array of credentials with `token`, `expiresAt`, and `principal` fields; each principal has `tenant`, `collective`, `agent`, and scopes such as `tasks:read` or `tasks:write`
Tokens must contain at least 24 characters

The server binds to loopback by default
A non-loopback `HOST` requires a literal IP address, a valid `TRUSTED_ORIGIN` and a credential with `execution:demo` or `execution:scenario`; missing or wrong route scopes reject execution
Bearer-authenticated machine clients may omit Origin, while browser requests must match the configured trusted origin and Host
Loopback browser requests must name a loopback host, including when both Origin and Host are supplied
Demo and scenario bodies must be empty JSON objects, with a default 1 KiB limit
The server shares four execution slots between direct routes and tasks it runs, and limits task admissions and direct execution to 30 requests per minute per remote IP
These limits are per process; a separate task-worker process and multiple service instances do not share the server semaphore or rate window
An authenticated demo uses the principal's tenant and collective, and the static Firebase viewer still hosts no execution or payment endpoint
Start the task worker separately with the same restricted database role and server-owned credential file:

```sh
DATABASE_URL=postgresql://APP_USER:PASSWORD@127.0.0.1:PORT/DATABASE \
AUTH_CONFIG_PATH=/secure/operator/auth.json \
node scripts/task-worker.mts
```

`TASK_WORKER_POLL_MS`, `TASK_WORKER_LEASE_SECONDS`, and `TASK_WORKER_MAX_ATTEMPTS` tune polling and recovery

Durable leases prevent an expired worker from publishing a result, but do not provide exactly-once external side effects or authorize payment retries

Without `DATABASE_URL`, task operations are ephemeral

Task admission accepts `{"kind":"inventory-transfer"}` and resolves it to the fixed, versioned execution contract returned as `execution_contract`
An explicit contract must exactly match the supported contract in `src/task-contract.mts`; arbitrary environments and unknown fields are rejected
Migration `008_task_execution_contract.sql` backfills existing tasks and prevents later contract changes, while workers validate the persisted contract again before execution
Idempotency still hashes the original JSON payload, so reordering payload keys can conflict with an existing idempotency key even when the explicit contract is semantically equivalent

The outbox worker needs `DATABASE_URL`, `MEMORY_TENANT`, and migration `006_outbox_inbox.sql`; it writes deduplicated notifications to the durable inbox
Start it separately:

```sh
DATABASE_URL=postgresql://APP_USER:PASSWORD@127.0.0.1:PORT/DATABASE \
MEMORY_TENANT=tenant-a node scripts/outbox-worker.mts
```

`OUTBOX_POLL_MS` defaults to 1000 and accepts 50 through 60000

`OUTBOX_BATCH_SIZE` defaults to 20 and accepts 1 through 100

Read notifications for an operator-selected collective with:

```sh
DATABASE_URL=postgresql://APP_USER:PASSWORD@127.0.0.1:PORT/DATABASE \
MEMORY_TENANT=tenant-a MEMORY_COLLECTIVE=inventory-team \
node scripts/read-notifications.mts
```

This is a durable notification feed
Consumers must read it and apply their own invalidation policy; it does not prove connected clients acted or cancel already-running work
Invalid events remain pending and retry
No dead-letter policy or external delivery is implemented

The local `/api/scenario` route stays ephemeral
For durable completed scenario reports, set `SCENARIO_DATABASE_URL`, `MEMORY_TENANT`, and `MEMORY_COLLECTIVE` together when exporting
The exporter persists the completed run and report atomically after applying the SQL migrations and granting the restricted application role access:

```sh
SCENARIO_DATABASE_URL=postgresql://APP_USER:PASSWORD@127.0.0.1:PORT/DATABASE \
MEMORY_TENANT=tenant-a MEMORY_COLLECTIVE=inventory-team \
node scripts/export-scenario.mts /tmp/collective-evidence
```

The output directory must be new
A revision conflict or failed final report insert rolls back the database transaction
To read a stored report, use the same scope and database:

```sh
SCENARIO_DATABASE_URL=postgresql://APP_USER:PASSWORD@127.0.0.1:PORT/DATABASE \
MEMORY_TENANT=tenant-a MEMORY_COLLECTIVE=inventory-team \
node scripts/read-scenario.mts RUN_ID
```

For operator-configured memory search, keep the trusted Ed25519 public-key allowlist outside the repository and set `TRUST_CONFIG_PATH`, `MEMORY_TENANT`, and `MEMORY_COLLECTIVE`
Keys embedded in reports are not automatically trusted
See the [memory search script](scripts/search-memory.mts) and [example provider configuration](provider/README.md)

## Refresh accounting for a delivered request

An operator can append a read-only observation for a delivered operation with a stored job ID:

```sh
TELEGRAPH_API_KEY=... node scripts/refresh-accounting.mts OPERATION_ID JOURNAL_DIR
```

This sends only `GET /agent/jobs/{id}` and writes a timestamped supplement under `JOURNAL_DIR/accounting/OPERATION_ID`

The supplement retains the request hash, job ID, reserved cap and provider-reported cost, a missing cost remains `null` and settlement stays `unverified`

The command does not POST, reconcile an unresolved request, query the account spend listing or change the original purchase record

Protect the API key and local journal, do not paste the key into shell history or commit the journal

## Evidence and experiments

All output paths must be new
Prefer `/tmp` or another directory outside the clone for reports and journals
Commands that write signed reports, benchmark runs, model proposals or transfer suites reject existing output files rather than overwrite them

## Verify an exported viewer bundle

Export the report shown in the viewer, then check the saved JSON offline:

```sh
node scripts/verify-evidence.mts /path/to/evidence-recorded.json
```

The verifier accepts a plain signed transfer report, an autonomous report, a console bundle, or an autonomous bundle

For bundles it checks `source_report` and, when present, cross-binds `purchase_evidence` by operation, job, request and answer hashes, including the parsed procedure

The verifier checks supplied JSON values, the recorded-reuse bridge below calculates and retains the SHA-256 of both original source files alongside its internal field bindings

The JSON result reports schema and integrity checks, `identityTrust: embedded-only`, purchase-binding status, payment status and `executionAuthorization: not-authorized`

Exit code 0 means internally verified, 1 means invalid, and 2 means not applicable to a verified purchased-use result

Embedded signatures establish internal consistency only, not provider identity or independent operator verification

Verification records the saved result and never executes the procedure or contacts Telegraph

An expired historical signature can be checked as integrity evidence, but it does not authorize execution

## Reproduce with new input

The recorded purchase and autonomous report are included at [examples/telegraph-purchase.json](examples/telegraph-purchase.json) and [examples/telegraph-purchased-run.json](examples/telegraph-purchased-run.json)

Create a new state file and two different task inputs outside the clone:

```sh
EVIDENCE_DIR="$(mktemp -d)"
STATE="$EVIDENCE_DIR/coordinator-state.json"
DIAGNOSTIC_LOG="$(mktemp)"
cat > "$EVIDENCE_DIR/task-v1.json" <<'JSON'
{"seed":"review-v1-first","records":47,"pageSize":6,"category":"fire","version":"v1"}
JSON
cat > "$EVIDENCE_DIR/task-v1-new.json" <<'JSON'
{"seed":"review-v1-new-input","records":83,"pageSize":9,"category":"water","version":"v1"}
JSON
cat > "$EVIDENCE_DIR/task-v2.json" <<'JSON'
{"seed":"review-v2-refusal","records":53,"pageSize":7,"category":"earth","version":"v2"}
JSON
```

The task fields are `seed` (string or integer), `records` from 1 to 1000, `pageSize` from 1 to 100, `category` (`fire`, `water` or `earth`) and `version` (`v1` or `v2`)

Verify the two recorded files and re-run the unchanged answer with the current local checker to issue a fresh v1 capsule:

```sh
node scripts/recorded-reuse.mts "$STATE" "$EVIDENCE_DIR/task-v1.json" examples/telegraph-purchase.json examples/telegraph-purchased-run.json 2>> "$DIAGNOSTIC_LOG"
```

This calculates and retains the raw source-file hashes, checks the operation, job, request, answer and procedure bindings, then checks the unchanged parsed procedure against the new synthetic input

The original files remain unchanged, no network request or purchase is made

Run the same v1 procedure on a different synthetic dataset without passing purchase files again:

```sh
node scripts/recorded-reuse.mts "$STATE" "$EVIDENCE_DIR/task-v1-new.json" 2>> "$DIAGNOSTIC_LOG"
```

Expected result: the JSON output has `status: reused` and `acquisition_calls: 0`, and the reported output count matches the local oracle for the selected category

Try the v1 procedure with the incompatible v2 contract:

```sh
node scripts/recorded-reuse.mts "$STATE" "$EVIDENCE_DIR/task-v2.json" examples/telegraph-purchase.json examples/telegraph-purchased-run.json 2>> "$DIAGNOSTIC_LOG"
```

Expected result: the JSON output has `status: refused`, and the task is refused before connector execution because the purchased procedure uses the v1 operation contract

This expected refusal exits with status 1 because the task did not succeed

An expired historical signature can still be checked as integrity evidence, but it is never passed to the coordinator for execution

The bridge issues a fresh local capsule only after checking the unchanged procedure against a new synthetic task

That fresh capsule can be reused for later compatible tasks while it remains valid, a new incompatible contract or expired local capsule is refused before connector execution

The new capsule is a local artifact and does not change the original purchase or establish new paid use

Run the scripted synthetic scenario and export its full report and evidence bundle:

```sh
node scripts/export-scenario.mts /tmp/collective-evidence
```

Verify a separately generated signed A/B transfer report offline:

```sh
node scripts/evaluate-proposal.mts examples/model-procedure.json /tmp/collective-signed-evaluation
node scripts/verify-evidence.mts /tmp/collective-signed-evaluation/transfer.json
```

`scripts/verify-evidence.mts` accepts the A/B evidence report written by `scripts/evaluate-proposal.mts`, autonomous reports, and console or autonomous evidence bundles

It checks capsule and checker signatures, then compares the included A/B outputs with synthetic inputs

It does not verify the full report written by `scripts/export-scenario.mts`

Embedded keys establish internal consistency only; use an independently configured trusted key registry to establish identity

These checks do not prove a live purchase, settlement, benchmark benefit or successful runtime rejection gates

Evaluate a frozen supplied procedure in a new output directory, then verify its A/B transfer report:

```sh
node scripts/evaluate-proposal.mts examples/model-procedure.json /tmp/supplied-evaluation
node scripts/verify-evidence.mts /tmp/supplied-evaluation/transfer.json
node scripts/transfer-suite.mts examples/model-procedure.json /tmp/supplied-transfer.json
```

The evaluator records the original procedure bytes and digest, runs an author check, then performs an A-to-B transfer with synthetic changed data
The transfer suite checks 30 deterministic cases from the public generator
These commands do not call a model or purchase an API response
Their output records unknown generation cost and no payment
One sample passed its author check, signed transfer and all 30 cases; the empty-result negative control passed none
This is one supplied procedure, not a model benchmark, secret holdout or independent operator test

Run a small paired recipient pilot with an already installed Ollama model, without a model download or paid request:

```sh
COLLECTIVE_LOCAL_MODEL=qwen2.5-coder:7b node scripts/model-pair.mts /tmp/recipient-pilot 3
```

Three pairs allow up to six generation requests
Both arms use the same installed model, contract, budgets and runtime limits; the only prompt difference is the frozen verified procedure supplied to one arm
The report measures one public cursor-pagination fixture family
It is not the scripted multi-family benchmark or a complete model evaluation
Generation cost remains unknown

Run the deterministic benchmark:

```sh
node scripts/benchmark.mts
```

The benchmark uses scripted solvers and synthetic tasks
It is not a model comparison
A local Ollama proposal experiment uses an already installed model and does not download one:

```sh
node scripts/model-proposal.mts /tmp/collective-proposal
```

Set `COLLECTIVE_LOCAL_MODEL` to select an installed model
A successful local run does not satisfy the live purchase gate or establish a paired model benchmark result
Model costs remain unknown

Live proposal and autonomous acquisition commands can make paid requests
Read the script usage and review all budgets before using them
They require operator-provided `TELEGRAPH_API_KEY`, an explicit spend confirmation for autonomous acquisition, and a durable journal outside the repository
No paid API keys are needed for checks, scenario exports, or offline verification
The recorded purchase in `examples/telegraph-purchased-run.json` was checked against its original answer and executed on synthetic inventory tasks
This does not establish model novelty, economic benefit or payment settlement

## Separate tasks with durable local reuse

The coordinator runs bounded synthetic inventory tasks and keeps verified procedures in one local state file
It uses a reference template by default, or accepts an explicit JSON DSL procedure as operator-supplied input, it does not make Telegraph purchases

```sh
TASK_DIR="$(mktemp -d)"
DIAGNOSTIC_LOG="$(mktemp)"
cat > "$TASK_DIR/first.json" <<'JSON'
{"seed":"reviewer-first","records":31,"pageSize":4,"category":"fire","version":"v1"}
JSON
cat > "$TASK_DIR/second.json" <<'JSON'
{"seed":"reviewer-second","records":53,"pageSize":7,"category":"water","version":"v1"}
JSON
node scripts/coordinator.mts "$TASK_DIR/state.json" "$TASK_DIR/first.json" examples/model-procedure.json > "$TASK_DIR/first-result.json" 2>> "$DIAGNOSTIC_LOG"
node scripts/coordinator.mts "$TASK_DIR/state.json" "$TASK_DIR/second.json" > "$TASK_DIR/second-result.json" 2>> "$DIAGNOSTIC_LOG"
```

The first result should be `verified`, the second `reused`, with the same `procedureDigest` and `capsuleDigest` despite different task IDs and input digests
The second process must report zero `acquisitionCalls`, both CLI runs make no purchase
Inspect the returned records and status, a refused or failed task is not a successful result

To check incompatibility, copy the first result's `capsuleDigest` into `reuseCapsuleDigest` in a new task using `version: "v2"`
The result should be `refused` with `reason: "incompatible-contract"` and zero connector calls
Without a pinned digest, v2 is a separate supported contract and may acquire its own reference procedure

Task bounds are 1–1000 generated records, page sizes 1–100, a bounded seed, an inventory category and contract v1 or v2
No arbitrary URLs, JavaScript or shell commands are accepted
The original purchased flat answer can be parsed with `parseFlatProcedure` and supplied as JSON without editing the procedure, keep its purchase export and answer hash separately

Use one active operator and a durable path outside the repository when retaining state
The file contains local public verification keys and is not an independent identity registry
Atomic replacement and a revision check prevent lost updates, a lock left by a crashed process fails closed and must only be removed after confirming that the writer is no longer running
This local coordinator does not provide production payment ownership, multi-instance acquisition or exactly-once external side effects

### Retain failure diagnostics

Both task CLIs emit a versioned JSONL failure receipt to stderr and exit 1 for failed or refused tasks. Redirect stderr to a separate writable log as above, and retain that log with the original task file and command. `task_input_sha256` identifies the exact task-file bytes; it is null if the file could not be read. The receipt includes an event ID, a task ID when known, bounded stage/error codes and any state-commit uncertainty. It excludes raw exception messages, input values and provider responses.

A failed state write must not erase the original failure stage: `failure_stage` retains it and `diagnostic_persistence_stage` identifies the subsequent write failure. `commit_state: unknown` means the operator must inspect state before retrying; it does not authorize another purchase. A persisted failed/refused result can still appear on stdout, so inspect its status and exit code.

The log is an operator-controlled destination, not an automatic fallback store. Choose a separate functioning filesystem if testing a state-disk outage. Without redirection or a working log sink, a stderr receipt is observable but not durably retained. Process termination, a broken stderr sink and total storage failure cannot guarantee a retained receipt. The temporary paths above are for local review; use a retained location for long-term evidence.

## Optional GitHub Pages viewer

The [Pages workflow](.github/workflows/viewer-pages.yml) runs only when manually started from `main`
Select GitHub Actions as the repository publishing source
It builds and stages the static viewer only
Pages does not inherit Firebase's HTTP response headers; the staged HTML still includes its browser policy and no-referrer metadata
This optional deployment is separate from the Firebase release workflow

## Reported purchase attribution

New journal observations retain a bounded attribution record alongside the normalized answer: endpoint, observation time, response digest and available conversation, message, source, provider and receipt identifiers
These are provider-reported identifiers, not independently authenticated identity or settlement
Missing fields remain null, historical journal entries and exports are not rewritten
`raw_response_sha256` hashes the actual response text when available; JSON-only injected transports instead record `serialization_sha256`, leaving the raw digest null
The exporter omits arbitrary payloads, URLs, credentials and wallet addresses, allowing an exact receipt hash only in the validated receipt field

## Shared purchase ownership

The default file journal is for one controlled operator with one durable journal directory
Before running concurrent instances, apply migration `009_purchase_ledger.sql` and set `PURCHASE_DATABASE_URL` and `PURCHASE_ACCOUNT_ID` together on every purchase CLI
Use the same account identifier and total micro-USDC budget for every worker spending the same provider account, including workers using different API keys
This mapping is operator configuration, not automatic provider-account discovery

The autonomous and live CLIs use the shared factory for purchase and reconciliation
Accounting refresh and read-only export also select this backend; set `PURCHASE_BUDGET_MICRO_USDC` to the same configured total for those commands
Provider API keys remain outside the database, and export never passes an API key to the journal
Use an application database role with only the required table access, not an administrative role

A committed reservation fences the single POST before network dispatch, including across competing processes and ambiguous replies
Unknown operations never retry POST, reservations remain held conservatively even after delivery
No automatic settlement-based release is implemented; reported cost alone cannot replenish spendable budget
An above-cap cost or disagreement between non-null cost observations freezes further account dispatch and preserves append-only observations for operator review
This does not establish provider exactly-once behavior or authorize automatic recovery from an unknown external effect
