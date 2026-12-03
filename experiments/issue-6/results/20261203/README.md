# Local model experiment: 2026-12-03

This is a frozen, local, synthetic three-arm experiment. It does not measure hosted economics, settlement, or real-task generalization. Each value below is copied from the completed run report; no summary metric is recomputed here.

- Status: `completed`; comparison valid: `true`
- Source revision: `52df87c70d99056464007727a23aa661bfa8e1a0`
- Model: `qwen2.5-coder:7b`; pinned digest: `dae161e27b0e90dd1856c8bb3209201fd6736d8eb66298e75ed87571486f4364`
- Protocol SHA-256: `a6fa343fd145ec643d0ba4a62b57bb958e434f2e7165c76c07ecdced3b34fb48`
- Assigned/attempted pairs: `30/30`
- Raw files: `395`; SHA-256 inventory: `sha256.json`

| Arm | Successful tasks | Intent-to-treat denominator | Success rate (report value) | Paired-complete count (report value) |
| --- | ---: | ---: | ---: | ---: |
| `no_memory` | 0 | 30 | 0 | 30 |
| `text_memory` | 0 | 30 | 0 | 30 |
| `verified_capsule` | 30 | 30 | 1 | 30 |

| Arm | Prompt tokens (report value) | Completion tokens (report value) | Duration ns (report value) | All reported |
| --- | ---: | ---: | ---: | :---: |
| `no_memory` | 16270 | 11383 | 1828186108883 | True |
| `text_memory` | 17280 | 11388 | 1833342744821 | True |
| `verified_capsule` | 22550 | 11380 | 1880444817333 | True |

![Checked execution results for all 30 assigned tasks](summary.png)

## Treatment interpretation

- `no_memory` (A) receives no supplemental procedure context.
- `text_memory` (B) receives the procedure as prose.
- `verified_capsule` (C) receives a complete prevalidated DSL procedure as supplemental prompt text. This run does not retrieve or verify a signed capsule.
- B and C differ in representation and supplied contents/context. This protocol does not isolate a trust-only effect; any difference must not be attributed to trust alone.

## Failure stage

- `procedure_rejected` means parsing rejected the response before connector execution; it is a generation/format failure, not a negative result from the independent task checker.
- `evaluated` means execution completed and the independent checker passed. `failed_verification` means execution reached the checker and it failed.
- `execution_failed` is a runtime failure; retain the exact `connector_calls` count. Other or unknown states remain their recorded states and are not silently grouped with checker failures.
- The per-arm `result.json` files retain the exact state and call count for each observation.

| Arm | `procedure_rejected` before connectors | `evaluated` (checker passed) | `failed_verification` (checker failed) | `execution_failed` |
| --- | ---: | ---: | ---: | ---: |
| `no_memory` | 30 | 0 | 0 | 0 |
| `text_memory` | 30 | 0 | 0 | 0 |
| `verified_capsule` | 0 | 30 | 0 | 0 |


## Reported inference usage

| Context | Prompt tokens | Output tokens | Reported inference time |
| --- | ---: | ---: | ---: |
| Task only | 16,270 | 11,383 | 1,828.19 s |
| Task + prose | 17,280 | 11,388 | 1,833.34 s |
| Task + supplied DSL | 22,550 | 11,380 | 1,880.44 s |

All 60 baseline responses were rejected before connector execution. All 30 supplied-DSL responses passed execution checks, ten per task family. The supplied-DSL arm used more prompt tokens; this result does not demonstrate token or monetary savings.

## Raw artifacts

- [Final report](report.json) · [Run manifest](manifest.json) · [SHA-256 inventory](sha256.json) · [Frozen preregistration](preregistration.md)
- Pair summaries: [pair 01](pair-01.json), [pair 15](pair-15.json), [pair 30](pair-30.json); every pair has a corresponding `pair-NN.json` file.
- Each arm directory contains its exact `request.json`, `response.txt`/`response.json`, and `result.json`; all original run artifacts are included and covered by `sha256.json`.


## Interpretation limits

- The three arms are independent conditions: no supplemental context, text procedure, and verified procedure capsule.
- A task is counted in the preregistered intent-to-treat denominator even if an arm fails; use the raw report for terminal state and per-pair details.
- Locally reported token/time values are descriptive metadata, not independent billing or hardware-cost evidence.
- No paid inference API was used; procedure authorship, retrieval preparation, verification, hardware opportunity cost, energy, storage, and maintenance remain unknown.
- This experiment has no paid API calls and does not establish statistical significance or production benefit.

The complete raw request, response, result, pair, protocol, run manifest, and SHA-256 inventory files are included unchanged. This publication README and summary.png/summary.svg are added summaries, outside the original run hash inventory. Earlier interrupted and preflight-failed attempts are retained separately in the private experiment archive and are not pooled with these 30 task sets.
