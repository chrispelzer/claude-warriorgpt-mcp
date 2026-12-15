# Check loop vs. OpenCode: benchmark

On 2026-11-24, both routes ran the same six Node tasks, from a small duration parser to a semver range matcher and an expression calculator. Each task had three rounds with `local.qwen3.8-27b`. Each result was checked against hidden tests the model never saw. The check loop ran the `warriorgpt-ask` CLI with the loop lane, in a worktree. OpenCode ran `warriorgpt-delegate`.

| Task | Passed: check loop | Passed: OpenCode | Median time: check loop | Median time: OpenCode | Tokens: check loop | Tokens: OpenCode |
|---|---|---|---|---|---|---|
| a-duration | 3/3 | 3/3 | 79 s | 110 s | 106k | 188k |
| b-cart | 3/3 | 3/3 | 70 s | 61 s | 63k | 102k |
| c-csv | 3/3 | 3/3 | 41 s | 60 s | 61k | 108k |
| d-report | 3/3 | 3/3 | 38 s | 31 s | 57k | 66k |
| e-semver | 1/3 | 3/3 | 528 s | 442 s | 738k | 1,085k |
| f-calc | 2/3 | 3/3 | 481 s | 397 s | 666k | 2,167k |
| Total | 15/18 | 18/18 | 62 min (sum) | 54 min (sum) | 5.1M | 11.1M |

Tokens are the mean per run. Passed means all hidden tests passed.

## What it showed

- The four small tasks are close, and the check loop uses about 60% of the tokens.
- OpenCode passed every round of the two harder ones.
- Two check-loop misses were exit 4, which the automatic fallback now hands to OpenCode.
- The third miss passed its visible check but failed one hidden test, which no fallback catches, so review the diff.
- The loop lane did the work in 13 of 18 check-loop runs.

## Caveats

- Three rounds per cell.
- The check loop's step limit went from 30 to 40 partway through.
- The last four runs ran in parallel.

So `start_opencode_job` is the route for real code changes, and the check loop stays for small checked tasks where you can name the files.
