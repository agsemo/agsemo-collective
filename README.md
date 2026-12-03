# agsemo collective

See how a procedure moves between agents, how it is checked, and why an incompatible procedure is refused

[Open the evidence viewer](https://agsemo-collective.web.app/)

[Watch the demo](https://www.youtube.com/watch?v=fBPrsfagpiA)

## Explore the viewer

1. Select **Inspect the recorded run** for the recorded testnet acquisition and its synthetic task results
2. Select **Show invented example** for separate invented teaching data
3. Use **Download invented example JSON** under **How to use this viewer** and **Import report** to try the local file flow
4. Use **Export report** to retain the original source, or **Back to recorded run** to return

Imported files stay in your browser and are labelled unverified

The recorded procedure was checked on two datasets, returning 7/7 and 15/15 expected records
The [purchase export](examples/telegraph-purchase.json) retains the original answer and hashes, the [execution report](examples/telegraph-purchased-run.json) retains its verification and transfer

The successful request's cost is unknown and settlement is unverified
The [request history](evidence/telegraph-attempts/README.md) lists all eight Telegraph requests, including the seven that gave no used result
The hosted viewer makes no new purchase and does not execute agents

## Reproduce with new input

Follow the [reproduction steps](DEVELOP.md#reproduce-with-new-input) to check the recorded purchase bundle, rerun it on a new synthetic input and see it refused under an incompatible contract

This reruns local synthetic work only, it does not repeat the recorded purchase

## Run locally

Requires Node.js 24 or later

```sh
npm ci
npm start
```

Open <http://127.0.0.1:3000>

Choose **Run scenario** for a fresh local synthetic run

It uses built-in procedures and needs no API key or payment

The app binds to loopback by default

## Operator setup

The demo is ephemeral by default

Operators can configure PostgreSQL persistence, trusted memory search, durable tasks and notifications, and optional paid proposal experiments

These features require separate environment scopes, restricted database roles, and operator-owned files

Read [DEVELOP.md](DEVELOP.md) for setup commands, environment variables, and deployment steps

## Limits

The demo uses synthetic inventory data and roles operated by one team

The local scenario does not make a purchase

One operator-recorded testnet answer passed local signature checks and synthetic transfer without manual repair

Embedded verification keys do not establish independent identity, and the recorded result does not establish model generalization, novel capability or monetary savings

Offline verification distinguishes checked signatures and bindings from recorded runtime gate claims. A top-level `status: verified` does not mean those gates were rerun; inspect `gateClaims.status` and `gateClaims.freshlyRecomputed` in the verifier output.

Model generation costs, hosted service costs and total cost comparisons are unknown

## More

See [DEVELOP.md](DEVELOP.md) for developer checks, optional operator configuration, experiments and viewer deployment

The [frozen three-family model comparison](experiments/issue-6/README.md) includes the exact source snapshot and an offline reconstruction command

[Completed results, chart and raw responses](experiments/issue-6/results/20261203/README.md) cover 30 task sets and 90 model responses. The supplied-DSL arm received a complete validated procedure; this comparison does not isolate a verification or retrieval effect and does not establish monetary savings. These results remain separate from the recorded purchase and scripted benchmarks.
