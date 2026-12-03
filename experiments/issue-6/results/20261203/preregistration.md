# Issue #6 local model comparison — preregistration v1

Status: frozen protocol, pending owner review before holdout generation/model calls.

## Provenance and scope

Harness base source revision: `52df87c70d99056464007727a23aa661bfa8e1a0` in parent-created worktree `/tmp/collective-issue-6-20261203`. These five source, test, and CLI files are intentionally uncommitted in this isolated worktree; the runner accepts exactly these frozen untracked paths (plus the pre-existing `node_modules` symlink), requires the base revision below, and verifies every SHA-256 before model inventory or holdout generation:

- `src/model-pair-families.mts` SHA-256 `eb0d85416f161973256020acd4d98c541b442a04386dacee0928d3a847bb0bc8`
- `test/model-pair-families.test.mts` SHA-256 `bfb3b460f5382409783b74f9c4172bc71d4de73a678eb239ab9d89cc72197539`
- `src/model-pair-multifamily.mts` SHA-256 `1ef5ba11562da2137337361e19dd60c3e3e59da049153a0d269eeb90e52bc266`
- `test/model-pair-multifamily.test.mts` SHA-256 `10e5b86efc0f54a1fe9cecbc4a77cc83baec2480f69e7e3260b18f0d2d968013`
- `scripts/model-pair-multifamily.mts` SHA-256 `2ea1f6c99b5a3da9720f839df766f416af5cea891c21457053c37467a2504a75`

This is a local synthetic controlled evaluation. It does not estimate hosted product economics or prove generalization to real tasks.

## Question and arms

For an identical task and exact local model, does supplying a fixed, previously verified procedure improve successful execution compared with no procedure or ordinary text retrieval?

A: no supplemental context. B: fixed plain-text procedure reference. C: fixed DSL procedure. Both supplemental arms use the same neutral label (`Supplemental context`) and the prompt does not describe one as more trustworthy; differences are the material format and contents. No acquisition/purchase, fine-tuning, provenance ablation or external API calls. Procedures are native-agent authored; authoring time/cost and original generation usage are unknown and remain null, so no total-cost/savings conclusion is permitted.

## Sample and task families

30 paired tasks, 10 each from: opaque cursor pagination; schema transformation; rate-limited read workflow. Each family has a distinct input/output contract, connector behavior and independent verifier. Fixtures are deterministic from seed `20261203`, generated only after the protocol SHA check, and hashed in the manifest. Across the full 30-task set each of the six A/B/C arm-order permutations occurs five times; within each 10-task family each permutation occurs once or twice. Task requests disclose only task inputs and common public connector contract; fixture rows and expected outputs never appear. The oracle is not serialized into run artifacts; only its digest is retained. A deterministic fixture suite is a harness sanity check, not evidence of genuine model generalization.

## Frozen generation settings

One local model only: `qwen2.5-coder:7b`, Ollama digest `dae161e27b0e90dd1856c8bb3209201fd6736d8eb66298e75ed87571486f4364` must match before and after the run. Stateless chat per arm/task. Temperature 0; seed `42 + pair_index`; JSON response format; context 8192; output cap 1536; 120 s arm timeout; connector budgets: 1000 calls, 5000 steps, 1000 items, 1 MiB procedure/result, nesting depth 8. Fresh local server/model inventory is verified before requests. No retries, repairs, or chat history. Rotate the six permutations of A/B/C in a fixed cyclic order balanced across the full set and nearly balanced within each family. A versus B versus C is paired on the exact same hidden task. Common system instructions and budgets must be identical; only designated treatment material may vary.

## Outcomes and denominators

Primary: verifier-passed tasks divided by all 30 assigned tasks (intent-to-treat), by arm and family; all unattempted tasks after a stop and all failed attempts count as unsuccessful. Also report paired-complete count / fixed denominator 30, where every arm returned a terminal identifiable response. Report paired C−A and C−B success differences, negative transfer, invalid output, execution failure, connector calls, generation prompt/completion tokens, model duration and wall time. Every attempted response/failure is retained. Incomplete/transport-uncertain requests stop the run and count as failures in intent-to-treat; they are never silently dropped. No significance or production gate is claimed from n=30.

## Accounting

Capture local inference token/time usage where returned; missing fields remain null. Monetary inference API cost is zero only for this local run; machine energy, depreciation/opportunity cost, procedure authorship, retrieval preparation, verification, storage and maintenance remain unknown unless separately evidenced. Do not assign zero to unknown fields and do not compute full cost per verified success or savings while material lifecycle terms are unknown. No purchases or paid inference are authorized by this protocol.

## Integrity and stop conditions

Before first request record source revision, clean status, model digest, protocol hash, task/oracle digests and generated task hashes. Retain exact requests, raw response bodies, parsed proposals, verifier results, usage metadata and SHA-256 manifest. Stop and mark comparison invalid on model digest change, mismatched model identity, uncertain request completion, changed protocol, oracle exposure or artifact write failure. No holdout inspection before the freeze hash.

If an individual write fails while the sink remains usable, persist an `invalid_unknown` fallback marker with the failed path and preserved payload. If both primary and fallback writes fail, report the sink failure on process stderr and invalidate the run; durable evidence cannot be guaranteed when the output device is unavailable.

## Approval gate

Owner reviews this protocol and the family interfaces/verifiers before holdout generation and any inference. Parent agent controls whether any further spend or external requests occur; this worker makes no paid calls.
