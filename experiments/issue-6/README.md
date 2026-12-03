# Issue #6 model comparison artifacts

`frozen-baseline/` preserves the five source, test, and CLI files plus preregistration used for the December 3 local experiment. Their bytes and SHA-256 values are the experiment record. The original source is pinned to base revision `52df87c70d99056464007727a23aa661bfa8e1a0`; running the harness against later product behavior would be a different experiment.

From a checkout containing this evidence, reconstruct that exact source environment in a fresh temporary worktree:

```bash
bash scripts/reconstruct-frozen-model-pair.sh /tmp/collective-issue-6-reproduction
```

The script checks the exact protocol SHA-256 and all five archived file hashes, requires exactly five source-hash entries, creates a detached worktree at the frozen base, copies in those exact files, and prints the protocol-pinned CLI command. Its default output directory is a sibling of the worktree (`DESTINATION.run`), so running the printed command will not dirty the frozen source tree and fail its preflight. It does not execute the harness or contact Ollama. The frozen protocol's approval gate is historical; any new inference run still requires explicit owner authorization. Reproduced artifacts must be kept separate from the original run and clearly identified as a reproduction.

The original source files live only in `frozen-baseline/`; they are not duplicated into the current product source tree. Do not describe a run on later code as a reproduction.

## Completed run

[December 3 results and all 90 raw responses](results/20261203/README.md): 30 paired synthetic tasks, with checked execution in 0/30 task-only, 0/30 prose-guided and 30/30 supplied-DSL conditions. Both baseline conditions failed DSL parsing before execution. The third condition supplies the full validated procedure, so this is not an isolated effect of verification, retrieval or memory format. Token/time totals and provenance are retained with the result.

![Completed local comparison](results/20261203/summary.png)
