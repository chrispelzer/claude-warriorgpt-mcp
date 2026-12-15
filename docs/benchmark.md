# Check loop vs. OpenCode: benchmark

A bench on 2026-11-24 gave the same six Node tasks (from a small duration parser to a semver range matcher and an expression calculator) to both routes, three rounds each, with `local.qwen3.8-27b`, and checked each result against hidden tests the model never saw. The check-loop route ran the `warriorgpt-ask` CLI with the loop lane, in a worktree; the OpenCode route ran `warriorgpt-delegate`.

| Task | Check loop: all hidden tests pass | OpenCode: all hidden tests pass | Check loop: median time | OpenCode: median time | Check loop: WarriorGPT tokens | OpenCode: WarriorGPT tokens |
|---|---|---|---|---|---|---|
| a-duration | 3/3 | 3/3 | 79 s | 110 s | 106k | 188k |
| b-cart | 3/3 | 3/3 | 70 s | 61 s | 63k | 102k |
| c-csv | 3/3 | 3/3 | 41 s | 60 s | 61k | 108k |
| d-report | 3/3 | 3/3 | 38 s | 31 s | 57k | 66k |
| e-semver | 1/3 | 3/3 | 528 s | 442 s | 738k | 1,085k |
| f-calc | 2/3 | 3/3 | 481 s | 397 s | 666k | 2,167k |
| Total | 15/18 | 18/18 | 62 min (sum) | 54 min (sum) | 5.1M | 11.1M |

Tokens are the mean per run. On the four small tasks the two are close and the check loop uses about 60% of the tokens. On the two harder ones OpenCode passed every round. Two of the check loop's misses were exit 4 (the check never passed), which the automatic fallback now hands to OpenCode. The third passed its visible check but failed one hidden test, which no fallback can catch: review the diff. The loop lane did the work in 13 of the 18 check-loop runs. Caveats: three rounds per cell, the check loop's step limit went from 30 to 40 partway through, and the last four runs ran in parallel. So `start_opencode_job` is the route for real code changes, and the check loop stays for small checked tasks where you can name the files.
