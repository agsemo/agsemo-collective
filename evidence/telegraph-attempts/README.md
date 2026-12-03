# Telegraph request history

This folder holds the sanitized records of every Telegraph request we made for agsemo collective, successful or not. There were eight, from two accounts, all on the Ethereum Sepolia testnet with test USDC and a reserve cap of 0.30 test USDC per request.

Only one request produced a procedure that we used. It is already published in [examples](../../examples): the [purchase export](../../examples/telegraph-purchase.json) and the [execution report](../../examples/telegraph-purchased-run.json) for `collective-live-4`. The other seven are here, with the accounting we have for both accounts, so nothing about the attempts is left out.

The network label is supplied by the operator. These files are exports from the operators' local journals, not provider receipts. Cost is `null` or absent where the provider did not report one, and unknown is not zero. Settlement was not verified for any request.

## All eight requests

| Operation | Account | Job | Started (UTC) | Provider status | Reported cost (test USDC) | What happened |
| --- | --- | --- | --- | --- | --- | --- |
| `collective-live-1` | first | `b696c855-e08b-4d8b-8cbc-25941e7b5b92` | 2026-12-01 19:20:02 | complete | unknown | Answer was not valid JSON, rejected by the parser before execution |
| `collective-live-2` | first | `7694b5ce-5e1f-4ecb-9a7c-60cd31d178bb` | 2026-12-01 19:26:02 | complete | unknown | Answer was not valid JSON, rejected by the parser before execution |
| `collective-live-3` | first | `39437ebc-22a6-4a34-81ff-04976cd9ed14` | 2026-12-01 21:55:56 | failed | 0.01 | Program text followed by a note that a valid program was still needed, not used |
| `collective-live-4` | first | `b30616e0-a9bc-4bfd-9395-ac271d8fc278` | 2026-12-01 21:58:54 | complete | unknown | Parsed without edits, passed the synthetic A and B checks (7/7 and 15/15) |
| `collective-new-account-1` | second | `16da9606-0be4-4f9e-af64-7e6d05cb2cff` | 2026-12-01 21:58:47 | complete | unknown | Not a valid bounded procedure, rejected at parsing |
| `collective-new-account-2` | second | `4db0a506-2f55-4f10-9a65-d2ee2ac04ee2` | 2026-12-01 21:59:50 | complete | 0.01 | Parsed, but the loop never advanced its cursor and exhausted its iteration limit |
| `collective-new-account-3` | second | none returned, later found as `5889edd6-b413-4fc2-8a5f-5d85ae1bf7fe` | 2026-12-01 22:01:20 | HTTP 504, job later failed | 0.01 | The reply was a request for more input, not a procedure |
| `collective-new-account-4` | second | `51591780-210b-4198-982f-90a1cbe63ef4` | 2026-12-01 22:03:45 | complete | unknown | The provider declined to answer, no procedure |

Reported costs add up to 0.03 test USDC across both accounts. Five jobs are unpriced. Reserve caps total 2.40 test USDC and are not spending.

The first two requests used the JSON procedure format. The other six asked for the flat line format. Requests two to four on the second account repeat the same task with a short hint added after the previous failure, the exact text of every request is in the `*-request.txt` files.

## Files

`first-account/`

- `collective-live-N.json`: sanitized purchase export for operations 1 to 3, produced by `scripts/export-purchase.mts`. It keeps the answer byte for byte next to its SHA-256.
- `collective-live-3-unresolved-1796162199697.json`: the autonomous runner report for operation 3.

`second-account/`

- `collective-new-account-N.json`: sanitized purchase exports for operations 1 to 4.
- `collective-new-account-N-autonomous.json`: the runner report for operations 1, 2 and 4. Each also contains a `local_exploration` section. That is a built-in procedure run as a separate control, labelled as not purchased, and it is not part of the purchased result. Operation 3 has the `-unresolved-` report instead.
- `collective-new-account-N-request.txt`: the exact request text for each operation.
- `job3-observed.json`: the job found by a read-only GET after the HTTP 504, matched to the journal by the SHA-256 of the question. The request was not repeated.
- `accounting.json`, `balance-before.json`, `balance-budget-check.json`: the account job listing and balances read before and after the four requests.
- `budget.json`: the budget arithmetic that stopped further requests.

Operation 4 of the first account is not copied here, because it is already public as the two example files linked above. Their SHA-256 values are `a41eb02097236b5e53db8577d60a59861cef7292bf296ff3c330ddc4532504d7` for the purchase export and `95c61837371510e22744f057e39ce979e4d280da0f8d6cc0e4a05fc50a846889` for the execution report, the same values the hosted viewer lists in its `deployment.json`.

`SHA256SUMS` lists every file in this folder.

## Source revisions

| Operations | Revision | Basis |
| --- | --- | --- |
| `collective-live-1`, `collective-live-2` | `e7fd136`, or a later revision up to `a1f3f9a` | See below |
| `collective-live-3`, `collective-live-4` | `3506df0`, unchanged on the purchase path through `12a0be9` | The flat request format (`9035525`) and the autonomous runner (`3506df0`) were committed before the requests, and the runner, parser, journal and client files do not differ between `3506df0` and `12a0be9` |
| all four second-account operations | `12a0be9` | Recorded by the operator when the key was loaded |

For the first two operations the journal does not store the checkout revision. What the files establish:

- `request_hash` is the SHA-256 of the request text. The text produced by `publicAcquisitionMessage()` hashes to `f0e3b2d87d9be2b158c89cc0bad19432bf5541b9f55c34066288002ddbc64309` from `e7fd136` onward, and that function does not exist in earlier commits. This matches both operations.
- The parser rejects both stored answers with the same error at `e7fd136` and at `a1f3f9a`.
- `a1f3f9a` changed how rejected answers are retained, it did not change the request or the parser.

## Checking the files

```sh
shasum -a 256 -c SHA256SUMS
```

An answer hash can be recomputed from its export:

```sh
jq -j .answer first-account/collective-live-1.json | shasum -a 256
jq -r .answer_sha256 first-account/collective-live-1.json
```

To confirm the request text and the rejection of the early answers, check out the source revision in a clean clone and run:

```sh
git checkout e7fd136
node --no-warnings -e "
import('./src/proposal.mts').then(m => {
  const { createHash } = require('node:crypto');
  console.log(createHash('sha256').update(m.publicAcquisitionMessage()).digest('hex'));
  const answer = JSON.parse(require('node:fs').readFileSync('PATH/TO/collective-live-1.json', 'utf8')).answer;
  try { m.parseProposal(answer); console.log('parsed'); } catch (e) { console.log('rejected:', e.message); }
});"
```

## What this does not show

- The files are our own exports. They do not show that the provider issued these answers, only what our journal recorded.
- No transaction receipt or settlement record exists for any request.
- The two accounts are operated by members of the same team.
- The first account's job listing after the fourth request exists only as a summary, four testnet escrow jobs with total reported cost 0.01 and three unpriced. The raw listing was not saved.
- Original journals and API keys are not published.
