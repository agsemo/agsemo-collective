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

Open `http://127.0.0.1:3000`, select **Run transfer**, then inspect or export the evidence

## What the demo checks

- Exact inventory records, including record contents and duplicates
- Signed capsule retrieval within the demo tenant
- Rejection of an incompatible contract version
- Rejection of an operation outside the connector registry
- Removal from retrieval after capsule revocation

## Current limits

The procedure is authored in code, model-driven discovery and a fair model baseline are not implemented

A and B are roles operated by the same team, all inventory data and outcome evidence are synthetic

The memory and budget ledger are in-process, they do not provide durable storage or production authentication

The Telegraph module contains discovery and budget primitives, a live paid request and its contribution to task completion remain unverified

The HTTP server binds to loopback by default and exposes only the synthetic demonstration, do not expose it as a production service

## Live procedure proposal

The [Anjoman API key flow](https://anjoman.ai/docs/using/api-keys) supports a per-message spending cap, configure `TELEGRAPH_API_KEY` in the local environment and keep the journal outside the repository

Amounts below are integer micro-USDC, choose an authorized total and per-request budget before running

```sh
node scripts/live.mts request trial-1 /tmp/collective-journal TOTAL_MICRO_USDC REQUEST_MICRO_USDC
node scripts/live.mts reconcile trial-1 /tmp/collective-journal TOTAL_MICRO_USDC
```

A completed answer must parse as a bounded procedure and pass local transfer verification before a verified report is written

Unknown outcomes keep their full reservation, rerunning the same operation returns its stored state without another purchase

A stale journal lock requires manual inspection of the original process before removal, API delivery and reported cost do not prove settlement finality
