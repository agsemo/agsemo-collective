# agsemo collective

See how a procedure moves between agents, how it is checked, and why an incompatible procedure is refused

**[Open the evidence viewer](https://agsemo-collective.web.app/)**

## Explore the viewer

1. Select **Explore example** to inspect a labelled synthetic report
2. Select **Download example JSON**, then **Import report** to try the local file flow
3. Use **Export report** to save the report currently shown

Imported files stay in your browser

The example uses invented data and makes no purchase

The hosted viewer only opens and exports reports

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

Live paid requests and their contribution to task completion remain unverified

Model generation costs, hosted service costs and total cost comparisons are unknown

## More

See [DEVELOP.md](DEVELOP.md) for developer checks, optional operator configuration, experiments and viewer deployment
