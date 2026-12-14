# claude-warriorgpt-mcp

An MCP server that gives [Claude Code](https://code.claude.com/) tools that hand work to Wayne State's [WarriorGPT](https://warriorgpt.wayne.edu/): `ask_warriorgpt` (plus job tools to run it in the background), which calls the WarriorGPT API directly, and `start_opencode_job`, which runs an [OpenCode](https://opencode.ai/) coding agent on a WarriorGPT model in a git worktree. Your Claude Code session stays on your Claude plan; only the tool calls go to WarriorGPT, so routine code generation does not count against your Claude usage.

It is plain Node with no dependencies and works on macOS, Linux, and Windows.

## Requirements

- Claude Code
- Node 22 or newer
- A WarriorGPT API key from https://warriorgpt.wayne.edu/developer/api-key
- For `start_opencode_job` and the automatic OpenCode fallback only: [OpenCode](https://opencode.ai/) (steps 1 and 2 of [docs/opencode-subagent.md](docs/opencode-subagent.md)). Nothing else in OpenCode needs setting up, and none of your OpenCode providers or subscriptions is used.

## Install

To have Claude Code do it for you, tell it: "Follow the setup instructions at https://github.com/chrispelzer/claude-warriorgpt-mcp/blob/main/docs/agent-setup.md". It checks what is already done, runs the steps below, and stops for the ones only you can do, like entering your API key.

To install by hand:

1. Store your API key. The server reads the `WARRIORGPT_API_KEY` environment variable first, then falls back to the system keyring on macOS and Linux.

   **macOS** (Keychain). Run this and paste the key at the hidden prompt (`-w` must come last):

   ```
   security add-generic-password -U -a "$USER" -s warriorgpt-api-key -w
   ```

   **Linux** (Secret Service, e.g. GNOME Keyring or KWallet; `secret-tool` comes from the `libsecret-tools` or `libsecret` package). Paste the key at the prompt:

   ```
   secret-tool store --label="WarriorGPT API key" service warriorgpt-api-key
   ```

   **Windows** (user environment variable). In PowerShell, paste the key at the prompt, then open a new terminal so the variable is picked up:

   ```
   [Environment]::SetEnvironmentVariable('WARRIORGPT_API_KEY', (Read-Host 'WarriorGPT API key'), 'User')
   ```

   On any system you can instead export `WARRIORGPT_API_KEY` from your shell profile, as long as Claude Code is started from that shell.

2. Install the server globally, at the latest release (see [Releases](https://github.com/chrispelzer/claude-warriorgpt-mcp/releases)):

   ```
   npm install -g github:chrispelzer/claude-warriorgpt-mcp#v1.1.0
   ```

   Leave out `#v1.1.0` to install the newest commit on `main` instead.

3. Register it with Claude Code for all projects.

   macOS and Linux:

   ```
   claude mcp add --scope user warriorgpt -- warriorgpt-mcp
   ```

   Windows (npm installs the command as a `.cmd` file, which needs `cmd /c` to start):

   ```
   claude mcp add --scope user warriorgpt -- cmd /c warriorgpt-mcp
   ```

4. Start a new Claude Code session and check `/mcp` shows `warriorgpt` as connected.

To update, rerun the `npm install -g` command with the new release's tag (or with `#<commit>`, or with no suffix for the newest `main`). [CHANGELOG.md](CHANGELOG.md) lists what changed in each release, and the `initialize` reply reports the installed version. If you manage Node with a version manager (asdf, nvm, fnm), the command is installed for the current Node version only, so reinstall after switching versions.

## The tool

`ask_warriorgpt` sends a prompt to a WarriorGPT model and returns its reply. Give it everything it needs: on its first try the model sees only what you attach. (With `check`, a missed first try gives it tools to read the files in scope and run code; see below.)

| Argument | Description |
|---|---|
| `prompt` | The task or question (required). |
| `model` | WarriorGPT model id. Default `local.qwen3.8-27b`. |
| `system` | Optional system prompt. |
| `context_files` | Absolute paths of files the server reads and attaches. |
| `output_file` | Absolute path. The reply is written there (overwriting) and only a short summary comes back. |
| `files` | Absolute paths the model may create or change, for multi-file tasks. Existing files are attached automatically and edited in place. Not with `output_file`. |
| `max_tokens` | Max output tokens for the first reply, default 16384. A reply cut off at this limit is reported as an error and nothing is written. |
| `loop_max_tokens` | Max output tokens for each tool-loop step, default 8192. The loop lane and verify steps run to a 16,384-token cap. |
| `think_budget` | With `files` or `output_file`: tokens of thinking allowed before the first reply has written anything, default 4096; each retry after a cut-off doubles it, up to 16,384. 0 turns it off (see below). |
| `loop_think_budget` | The same for tool-loop steps, default 1536. The loop lane and verify steps think without a cutoff. |
| `loop_thinking` | `auto` (default), `on` or `off`: when to ask the server to skip thinking on loop and verify steps. `auto` asks after the first runaway. |
| `check` | With `files`: a shell command run after the edits are written, for example `npm test`. Exit 0 counts as passing. A plain `node ...` command (no pipes, variables, unquoted globs or other shell syntax) is spawned directly with the server's own Node binary, which skips the shell. |
| `cwd` | Folder the check runs in. Default: the project root, the nearest folder above `files` with a project marker (`.git`, `pyproject.toml`, `setup.py`, `setup.cfg`, `package.json`, `composer.json`, `go.mod`, `Cargo.toml`, `Gemfile`, `pom.xml`, `build.gradle`, `Makefile`), never the home folder and never above the current folder when the files are under it; without one, the current folder if it holds the files, else their common folder. The log's first lines say which folder was chosen and why. |
| `loop` | With `check`: after a missed first attempt, switch to the tool loop (default `true`). `false` retries whole replies instead, up to `max_attempts`. |
| `parallel` | With `check`: one-shot attempts sent at once, each checked in its own copy of the tree, raced by the loop lane from the start; the first to pass wins and the rest are cancelled (1 by default, at most 6). See below. |
| `loop_lane` | With `check`: a tool-loop lane races the one-shot attempts from the start, in its own copy of the tree (default `true`). `false`: the one-shot attempts go first, then the loop starts from their best. |
| `max_steps` | With `check`: tool-loop steps, default 30, at most 40 (CLI: `--max-steps`). A result that ran out says so with a `note:` line. |
| `verify` | With `check`: after it passes, the model runs a short self-check that tests the spec rules the check misses and fixes genuine failures (see below). Default `false`. |
| `max_attempts` | With `check` and `loop: false`: tries, 3 by default, at most 5. |
| `check_timeout_s` | Seconds before the check is stopped (its whole process tree), 300 by default, at most 3600 (CLI: `--check-timeout`). Slow suites, such as PHPUnit or a full pytest run, may need more; a result whose check timed out says so with a `note:` line. |
| `temperature` | Temperature for the first attempt. Default 0.6 for Qwen models, sent with Qwen's recommended thinking-mode sampling (`top_p` 0.95, `top_k` 20, `min_p` 0, `presence_penalty` 1.0); the server's own for other models. |
| `retry_temperature_step` | With `check` and `loop: false`: added to the temperature on each retry, capped at 0.8. Default 0.1; 0 keeps it flat. |
| `log_file` | Absolute path. Each attempt's full reply, any apply error, the check output and every tool-loop step (tool call and result) are appended there, for diagnosing a miss. |

`context_files`, `output_file`, and `files` are what save Claude usage: file contents go from disk to WarriorGPT and back without passing through Claude. Claude should still read and check what was written.

With `files`, the model replies with one block per file: the full contents for a new file, or search/replace edits for an existing one, so a small change to a large file costs a few lines instead of a rewrite. The server checks every block before writing anything. Search text that differs from the file only in indentation, trailing spaces or runs of whitespace still matches, and so does search text with the `12: ` line-number prefixes `read_file` shows on every line (they are removed from the replacement too) or, as a last resort, with typographic quotes, dashes and odd spaces where the file has plain ones. The result says which edits matched loosely, and a loose match never counts when it fits more than one place. A search that misses comes back with a hint: the replacement is already in the file (the edit may already be applied), or the closest lines in the file, numbered. A last block missing its `=== END FILE ===` line is accepted. If a block names a file not in `files`, edits a file that does not exist, or has search text that is missing or matches more than one place, nothing is written and the error lists each problem, so Claude can retry with a sharper prompt. Files with Windows line endings keep them.

### Check, racing the tool loop

With `check`, the first attempt is one request with every file attached, as above. By default there is one one-shot attempt — temperature 0.6, `think_budget` (4,096 tokens by default) — raced from the start by a tool-loop lane in its own copy of the tree. The loop lane has no thinking cutoff: its steps run to a 16,384-token output cap, up to `max_steps`. The one-shot reply is applied in its own copy of the working folder and checked there as soon as it arrives. The first lane to pass the check wins and the other is cancelled; the winner's edits are written to the real files and checked once more. If neither passes, the real files are left as they were.

`parallel: n` (at most 6) sends n one-shot attempts at once, as a portfolio of thinking budgets: temperature 0.6 with `think_budget`, 0.3 with three times that, and 0.8 with five times that (20,480 by default), the cycle repeating for attempts 4 to 6; output caps are budget plus `max_tokens`, at most 32,768. An attempt cut off at its budget is reissued with its analysis so far, an order to write its edits, and twice the base budget (8,192, then 16,384 tokens by default, with the output cap raised to leave 8,192 tokens to write); cut off a third time, it is dropped as out of thinking budget. An attempt that spends its output on thinking is dropped at once (no runaway retries in the race). `loop_lane: false` (CLI: `--no-loop-lane`) restores the old order: the one-shot attempts go first, and if none passes the real files get the attempt with the fewest failing tests (the longer thinker breaking ties) and the tool loop starts from it; its first step gets a thinking budget near what the attempts that finished their thinking used, with room to write, until one makes an edit (a step that only reads keeps it). In that order, as soon as every other attempt is out without a pass, the last one still thinking is cut off and told to write its edits now.

The copies skip `.git`, link `node_modules` instead of copying it, and are deleted afterwards; a folder over 5,000 files or 200 MB, one with a linked folder or a broken link, or `files` outside `cwd`, falls back to one attempt. Cancelled attempts' tokens are counted, estimated from what had streamed.

A check in a copy must test the copy. A Python package installed in editable mode would otherwise be imported from the real tree, so every attempt would be checked against the original code. Checks in a copy run with the copy's `src/` (if there is one) and its root first on `PYTHONPATH`, ahead of any value already set. Before the first check, a quick probe (at most 10 seconds, skipped when no task file belongs to a Python package or module) asks Python where each package holding a task file is found, using the check's interpreter if its command starts with one, else a `.venv` or `venv` in the tree, the active virtualenv, or `python3`. It also looks for packages in the tree's top-level `node_modules` that link back into the tree (workspaces, `npm link`) and hold a task file. Either finding is a warning: code imported that way runs the real files, not the edits. The probe cannot see inside a check that builds its own environment (tox, nox, `uv run`, a container).

A check that cannot run stops the job instead of sending the model to fix the environment. Before anything is sent, the check's program (its first word, after any `VAR=value` settings; shell builtins are skipped) must exist: a path such as `.venv/bin/python` is looked up from `cwd`, a bare name on `PATH`. During the run, any check run whose own program fails to start (exit 126 or 127, or "command not found", "No such file or directory" and the like naming that program) stops every attempt at once, with a usage error: `the check command could not run from <cwd>: <first line>; fix the check or pass cwd` (CLI exit 2, an MCP error). Files are restored as usual. A program that is itself one of `files` is exempt, since the model may have broken it.

When the check never passes, the result also looks at why. If every check run failed with the same output (after removing copy paths, timings and object addresses), it warns that the check setup may be wrong rather than the model's code. If an attempt ran out of thinking budget before writing anything, it says that too, since that is the budget, not a wrong answer. Warnings appear as `warning:` lines in the result and the log, and in the CLI's JSON line as `warnings`. A loop that used all its steps, or a check that timed out, adds a `note:` line naming the setting to raise.

The tool loop works through the API's native tool calling, streamed. It gets five tools:

- `read_file`: a file in `cwd` (or an attached file), with line numbers.
- `edit`: one search/replace in a file listed in `files`, with the same matching rules as above. The system prompt lists those files up front, so the model does not try to edit helper files; an edit to any other file is refused.
- `run_check`: runs the check and returns its output. Output over 4,000 characters shows its first 1,500 and last 2,500 characters, and the full output is saved to a temp file named in the result (`[full output: <path>, N lines; read_file it with offset]`), which `read_file` may open until the loop ends. `run_node` output is cut the same way.
- `run_node`: runs a JavaScript snippet as an ES module with the same Node binary that runs the server (`process.execPath`), in `cwd`, with no shell, a 30-second timeout and capped output. It is sandboxed with Node's permission model. It may read the working directory, the attached `context_files`, the original tree (for a copy), and any `node_modules` folders above those (a monorepo's hoisted packages); it may not write, create, delete or link any file anywhere, and may not start child processes, workers or addons. A snippet stopped by the sandbox gets those rules back with its output. The model uses it to call the code and see what it really returns.
- `done`: accepted only when the check passes with the latest edits.

If a loop request is over the model's context window (the gateway answers 400 with `context_length_exceeded`), the history is cut hard (every older tool result trimmed, all `reasoning_content` dropped, the latest tool result kept) and the request is sent once more; if it still does not fit, the call stops with an error. A one-shot request over the window stops at once with a usage error (CLI exit 2) suggesting fewer or smaller `context_files`, fewer `files`, or a smaller task.

Several `read_file` and `run_node` calls in one reply run at the same time; edits, checks and `done` run in order. The loop runs until `done` is accepted or `max_steps` runs out (default 30). Older tool outputs are cut down in batches, to keep the history small without breaking the server's cached prompt prefix every step. Each reply's `reasoning_content` goes back on its assistant turn, so the model keeps its earlier analysis between steps; old turns lose it when the history is trimmed. It works with OpenAI-compatible servers that accept the field (vLLM does). If the check never passes, every file is put back byte for byte and any new file is deleted. The result says which attempt or step passed, the lines added and removed, and the tokens used.

`run_node` needs Node 22 or newer: it runs with `--permission`, or `--experimental-permission` before 22.13. Snippets are read-only: no `--allow-fs-write` is passed, so they cannot create, change, delete or link any file, in a copy or in the real tree. (In one real run a model used `run_node` to fake a virtualenv and a `sitecustomize.py` in the user's project to get a broken check to pass.) Only `edit` changes files, and only the files in `files`.

With `verify`, once the check passes the model runs a short self-check in the tool loop, up to 8 steps. It rereads the task and the spec, picks the rules the tests skip (edge cases, invalid inputs, exact error messages and values, every case the spec lists), and tests them with `run_node`: import the module, assert many cases in one snippet with `node:assert/strict`, and print each failure with its input, the expected and the actual value. For each failure it rereads the spec text: if its assert contradicts the spec, the assert is wrong, and it fixes the assert and runs it again; it changes the code only when it breaks a rule the spec states, sends every edit that fix needs in one reply, and runs the check in the same reply. When its asserts pass, it calls `done`. In verify mode a `done` before any `run_node` probe is refused once, with an order to test the spec rules first, and on the second-to-last step the model is told to call `done` now.

The self-check never starts a fresh conversation after a race win. When the loop lane won, it continues in the lane's own conversation, which keeps the lane's analysis and the cached prompt; when a one-shot attempt won, it continues that attempt's conversation. Verify steps think without a cutoff and run to the loop lane's 16,384-token output cap.

The result says `verify: passed` (the self-check found nothing to fix), `verify: fixed` (it made N edits, and the check still passes), or `verify: incomplete` (it ran out of steps). When it is incomplete, its edits are kept if the check still passes and undone if it fails: the files go back to how they were when the check passed. An incomplete self-check is still a success: `ok` is true, the files pass the check, and the CLI exits 0. The JSON line and `structuredContent` carry `"verified": true` when the self-check finished and `"verified": false` when it ran out of steps.

Qwen can think for a very long time before writing anything. Two limits keep that in check, client side. A reply still thinking past its thinking budget with nothing written (`think_budget`, 4096 tokens for the first reply; `loop_think_budget`, 1536 for loop steps) is cut off and asked again, with its analysis so far attached and an order to stop analysing and write the edits or call a tool. A reply that used its whole output budget on thinking (finish `length`, or finish `stop` with no edits and thinking above 90% of the limit) is retried the same way. At most two such retries per reply, each with twice the thinking budget of the last (up to 16,384 tokens); they do not count as attempts. The parallel first attempts get one reissue after a budget cut-off and none after a runaway: they are dropped as misses instead. In the tool loop (the loop lane and the verify self-check included), runaway steps do not use up steps (up to six per loop). In the fix loop, each budget cut-off in a row doubles the next step's thinking budget, up to the step's output limit less 1,024 tokens to write the call, until a step calls a tool. A step cut off at the output limit gets its analysis so far back with the nudge, as a budget cut-off does. Retries also send `chat_template_kwargs: {"enable_thinking": false}`; WarriorGPT accepts the field but currently ignores it, and a server that rejects it is detected once and not sent it again.

### Retries without the loop (`loop: false`)

The server writes the model's edits, runs the command, and if it fails sends its output back to the model (the first 1,500 and last 2,500 characters of a long one, so the first traceback is kept) and asks for a fix. The edits stay in place between tries, as an agent's would: the retry shows the model every file as it is now and asks for edits against those current contents, so it fixes what broke instead of redoing the whole change. Only the latest reply is kept in the conversation. If no try passes, every file is put back byte for byte and any new file is deleted, so a failed call leaves the tree as it found it. The result says which attempt passed, the lines added and removed, and the tokens used; each attempt is logged to `usage.jsonl` with an `attempt` field.

The check runs on your machine, in your shell, like any command Claude runs. Claude chooses it, so it is the same trust as Claude's own Bash calls. Keep it fast and focused: the tests for the files in scope, not the whole suite.

A reply that cannot be applied (missing search text, a file outside `files`) or that is cut off at `max_tokens` also counts as a failed attempt, and its error goes back to the model.

### `warriorgpt-ask` CLI

The same call from a shell:

```sh
warriorgpt-ask --prompt-file brief.md --files src/a.js --files test/a.test.js \
  --context src/util.js --check "npm test" --cwd .
```

Flags: `--prompt` or `--prompt-file`, `--files` and `--context` (repeat or comma-separate), `--check`, `--cwd`, `--parallel`, `--no-loop-lane`, `--max-steps`, `--verify`, `--no-loop`, `--max-attempts`, `--check-timeout`, `--keep-failed`, `--log`, `--output-file`, `--model`, `--system-file`, `--max-tokens`, `--loop-max-tokens`, `--think-budget`, `--loop-think-budget`, `--loop-thinking`, `--max-concurrency`, `--json`. Relative paths resolve against the current folder. It prints the result, then one JSON line `{ok, attempts, steps?, verified?, files, tokens, warnings?, kept?, ms}` (`steps` only when the tool loop ran, `verified` only with `--verify`: true when the self-check finished, false when it ran out of steps; `warnings` only when there are some, see above; `kept` only on 4 with `--keep-failed`: the folder the closest attempt was saved to). Exit codes: 0 passed (or no check), 1 the reply could not be applied (no check), 2 usage error (including a check that cannot run from `cwd`), 3 WarriorGPT unreachable or returned an error, 4 the check never passed and every file was restored. With `--keep-failed <dir>`, before the restore the closest state's versions of the `--files` paths are saved under `<dir>` (relative to the project root, plus a `CLOSEST.md` with their source, failing-test score, check command and last check output). The closest state is chosen from the loop lane's copy, the best one-shot attempt and the real working tree (after `--no-loop` retries or the in-tree tool loop), by fewest failing tests, and the JSON line also carries `"kept": "<dir>"`. On 4 the JSON line carries `"fallback": "opencode"`, and the MCP tool returns an error with `structuredContent: {ok: false, fallback: "opencode", attempts, steps}`: the task needs an agent that can run the code and read around it. A `start_warriorgpt_job` hands it to an OpenCode worker by itself (see [OpenCode jobs](#opencode-jobs)); after a plain `ask_warriorgpt` call or the CLI, use `start_opencode_job` or `warriorgpt-delegate` rather than retrying the same call.

### Background jobs

An MCP tool call blocks until it returns, and a checked task can run for several minutes, longer than an MCP client waits on one call. For anything with `check`, use the job tools instead of `ask_warriorgpt`:

| Tool | What it does |
|---|---|
| `start_warriorgpt_job` | Takes the same arguments as `ask_warriorgpt`, starts the run in the server process and returns a `job_id` at once. Bad arguments (for example `check` without `files`) fail here, not later. It also takes `opencode_fallback` (default true): when the check never passes, the same job hands the task to an OpenCode worker (see [OpenCode jobs](#opencode-jobs)). |
| `start_opencode_job` | Starts an OpenCode coding agent on WarriorGPT in a git worktree and returns a `job_id` at once. See [OpenCode jobs](#opencode-jobs). |
| `get_warriorgpt_job_status` | `job_id` gives the state (`queued`, `running`, `cancelling`, `done`, `failed`, `cancelled`), the time elapsed, progress (one-shot replies, the latest tool-loop step, request retries, and `next_retry: {attempt, of, reason, at}` while a retry is waiting), the job it waits for (`waiting_for`) when it is queued behind one, the last `log_lines` log lines (default 15, max 100) and `next_poll_s`. With no `job_id` it lists every job. |
| `get_warriorgpt_job_result` | The result of a finished job, in the same shape `ask_warriorgpt` returns: the text, `isError`, and `structuredContent` with `ok`, `fallback` and `attempts` when the check never passed. An OpenCode job answers with `structuredContent` `{ok, kind: "opencode", exit, status, name, branch, worktree, base_sha, commits, run_dir, needs_input}`. A job that has not finished answers with its state instead. |
| `cancel_warriorgpt_job` | Stops the job's requests and checks and puts every file it may change back as it was. For an OpenCode job it stops the worker; its worktree and any commits stay where they are, unmerged. A queued job is dropped at once; a running one usually stops within a second or two, and the call waits up to 5 s for that. |

The status and result tools take `wait_s` (at most 30): the call waits that long for the job to finish, and answers as soon as it does. The tool descriptions ask the model to poll about every 30 s (15 s in the first minute, 60 s after five minutes) and to do other work in between.

Jobs live in the server process. At most three run at once (`WARRIORGPT_MAX_JOBS`) and the rest queue, up to 20. A job whose `files` or `output_file` overlap those of a running job, or of a job queued before it, waits until that job finishes: a job that misses restores its files from its own snapshot, which would wipe the other job's edits. Finished jobs are kept for an hour. When the client disconnects, running jobs are cancelled and their files restored, since nobody is left to read the results; a plain `ask_warriorgpt` call still in flight finishes as before. On SIGTERM or SIGINT the server cancels every run, jobs and plain calls alike, waits for their files to be restored (at most 10 s), and then exits. Each job also leaves a small state file on disk for dashboards (see [Job state files](#job-state-files)).

#### Job state files

Jobs live in the server process, so a dashboard or another tool cannot ask it what runs. Each job therefore also has a state file, `jobs/<job_id>.json` in the state directory (`%LOCALAPPDATA%\warriorgpt-mcp` on Windows, `~/.local/share/warriorgpt-mcp` elsewhere). It is written when the job is queued, starts, names its OpenCode worker and finishes, always whole (written to a temporary name, then renamed), and removed when the server forgets the job an hour after it finished. A server that died leaves its files behind; the next server to start removes the ones older than a day.

```json
{ "v": 1, "id": "oc-5d504358", "kind": "opencode", "name": "fix-login", "dir": "/home/me/app", "mode": "write",
  "model": null, "state": "running", "created": "2026-11-29T21:14:16.000Z", "started": "2026-11-29T21:14:16.010Z",
  "finished": null, "updated": "2026-11-29T21:14:17.500Z", "server_pid": 41056, "host": "my-pc", "session": "<claude code session id>",
  "worker": { "name": "fix-login", "model": "warriorgpt/local.qwen3.8-27b", "mode": "write", "run_dir": "<state dir>/runs/app/fix-login" },
  "exit": null, "ok": null, "error": null }
```

`kind` is `ask` (`start_warriorgpt_job`) or `opencode`; `state` is the job state the status tool reports; `model` is the one the call named (null: the default); `worker` is the OpenCode worker once it has started (an ask job gets one when it falls back); `exit` and `ok` come from the result. A file never holds the prompt, the brief, file contents or the log. A reader should treat a job whose `server_pid` is gone on `host` as ended. Set `WARRIORGPT_JOBS_DIR` to another folder, or to `off` for none.

A `tools/call` that carries `_meta.progressToken` gets `notifications/progress` messages while `ask_warriorgpt` runs, one for each reply, tool-loop step or retry, with a short message like `1 one-shot reply, fix step 4 of 30`. Clients that reset their tool timeout on progress can then wait out a checked call. Unknown tool names, both MCP tools and the tool loop's tools, are answered with the list of real ones.

The `warriorgpt-ask` CLI with the Bash tool's `run_in_background` still works. Claude keeps working, gets notified when it exits, reads the summary and the JSON line, and reviews `git diff`:

```sh
warriorgpt-ask --prompt-file /tmp/brief.md --files src/a.js,test/a.test.js --check "npm test" --cwd "$PWD"
```

A rule for your `CLAUDE.md`: "For a WarriorGPT code change, use `start_opencode_job` and poll it. For a small change with a check where you can name every file, `start_warriorgpt_job` is faster and lighter, and it hands the task to OpenCode by itself if the check never passes. Use the `ask_warriorgpt` tool only for quick, unchecked calls and narrow questions about named files."

### OpenCode jobs

`start_opencode_job` runs `warriorgpt-delegate` (see [Compared with OpenCode](#compared-with-opencode)) in the server process: an OpenCode agent on a WarriorGPT model that reads the repo, edits files, runs commands and commits its work. It needs OpenCode installed (steps 1 and 2 of [docs/opencode-subagent.md](docs/opencode-subagent.md)); no OpenCode provider setup is needed, and none of yours is used. The worker is sealed: its OpenCode config names only the WarriorGPT provider and leaves out your own config, plugins and logins, so it cannot spend an OpenCode Go or other subscription. Its one plugin is the package's [delete guard](#the-delete-guard).

| Argument | Meaning |
|---|---|
| `dir` | Absolute path of the project (required). Write mode needs a git repository. |
| `brief` | The task. It must stand alone: the worker sees only this, the files under `dir` and any `instructions` files. |
| `mode` | `write` (default): edit and commit on branch `dl/<name>` in a worktree under the state directory. `read`: only read and report. |
| `name` | Task name (lower-case letters, digits, dashes); made up when left out. A reply needs it. |
| `reply` | With `name` and `dir`, answers the worker's questions and continues the same session. |
| `model`, `timeout_min`, `instructions` | WarriorGPT model id (default `local.qwen3.8-27b`); minutes before the worker is stopped (default 30, max 240); absolute paths of extra instruction files. |
| `include_uncommitted` | Default true: the worktree starts from a snapshot commit of your uncommitted and untracked (not ignored) work, built in a temporary index, so your own index, HEAD and files are never touched. The result then says to bring over only the worker's commits with `git cherry-pick <snapshot>..dl/<name>`. |

Poll it with the same job tools, about every 60 s; a task usually takes 1 to 10 minutes. `exit` in the result is the delegate's exit code: 0 done (review the diff it names, then merge yourself; the worker never merges or pushes), 4 the worker asked questions (`needs_input: true`, not an error: answer with `reply`), 9 no change made, 8 timed out, 3 WarriorGPT unreachable, 1 or 10 failed or partial. At most two OpenCode jobs run at once (`WARRIORGPT_MAX_OPENCODE_JOBS`), since each holds a worktree.

#### The delete guard

Every worker runs with a small OpenCode plugin, [`delegate/opencode/plugins/delete-guard.js`](delegate/opencode/plugins/delete-guard.js), that reads each shell command before it runs ([`delete-guard.mjs`](delete-guard.mjs) holds the rules). It refuses:

- a recursive delete whose target is outside the worker's worktree (or its run folder), or is the worktree root itself: `rm -r`/`-rf`/`--recursive`, `find ... -delete` and `find ... -exec rm`, `rd /s` and `rmdir /s`, `Remove-Item -Recurse` and its aliases, `rimraf`, `git clean` run outside the worktree, and `shutil.rmtree`, `fs.rmSync(..., { recursive: true })` or `rimraf` in `node -e` and `python -c` code. It follows `cd`, `bash -c`, `powershell -Command`, `cmd /c` and `$(...)`.
- any of those whose target is a drive or is named like one (`C:`, `C:\`, `/c`, `/`, `C:*`, a name holding U+F03A, the character Git Bash stores for `:`), or that would walk into a folder named like one;
- any of those whose target cannot be known (a variable, command substitution, `xargs` input, pipeline input to `Remove-Item`), so the worker writes the literal path instead;
- a link inside the worktree whose real path is outside it;
- on Windows, a `docker run` or `docker create` with `-v` or `--mount` that does not set `MSYS_NO_PATHCONV=1` in the same command, or whose host path has a backslash. Git Bash rewrites those paths, and a backslash path can leave a folder named `C:` in the worktree.

`rm -rf node_modules`, `rm -rf ./build`, `rm -rf "$PWD/tmp"` and `MSYS_NO_PATHCONV=1 docker run -v "C:/path/to/worktree:/work" ...` run as before (the worker agent's own permissions still deny the plain `rm -rf <path>` spelling, as they always did). A refusal is a tool error that names the rule and the allowed form, so the worker can retry correctly, and it is logged as one JSON line (time, job, command, rule, target) in `guard.jsonl` in the state directory. The worker rules say the same in one paragraph, and tell the worker to stop with `NEEDS_INPUT` rather than delete a drive-named folder.

The guard is a parser, not a sandbox: it does not see a script the worker writes to a file and then runs, or deletes in languages other than shell, PowerShell, cmd, Node and Python inline code.

When a `start_warriorgpt_job` with a check never passes, every file is restored and, unless `opencode_fallback` is false, the same job starts an OpenCode worker on branch `dl/fb-<id>` in the repository that holds the files, with a brief made from the prompt, the files, the check and the last failure. The job stays running until the worker finishes. Its result carries `fallback: "opencode"`, the ask's `attempts`, and the worker's result under `opencode`; the text has both. A folder outside git skips the fallback and says so.

### Retries and the request limit

The gateway lets each API key have 6 requests in flight and answers the rest with 429 and a `Retry-After` header. A checked job sends `parallel` one-shot attempts plus the loop lane, so two jobs at once could go over. Every request the server or the CLI sends therefore takes a slot from one limit, 6 by default. The limit is shared by every job in the process, and through lock files by every `warriorgpt-mcp` and `warriorgpt-ask` on the machine that uses the same key. The lock files are in `slots-<key hash>` in the state directory. A slot left behind by a process that crashed is taken over once its pid is gone, or once the file has gone untouched for two minutes (a live holder touches it every 30 s). Set the limit with `WARRIORGPT_MAX_CONCURRENCY` or `--max-concurrency <n>` (on the CLI, or at registration: `claude mcp add ... -- warriorgpt-mcp --max-concurrency 4`); 0 turns it off. A request waiting for a slot simply waits. Lower the limit if you also use the key from somewhere else.

A request is sent again, up to 5 more times, when:

- the gateway answers 429 for a busy key, or 502 or 503 (`upstream_error`, `upstream_unavailable`; for 502 `upstream_unreachable` see below). A quota 429 (`quota_exceeded`) or a wait over 60 s fails at once.
- the gateway answers 504 (`upstream_timeout`): at most 2 retries. A 500 (`internal_error`): at most 1.
- the gateway answers 502 `upstream_unreachable` (the connection to the model server was reset before it answered): at most 2 retries. A reset that a network filter triggers on the request's content fails the same way every time, so when these retries run out the error adds: "the same request was reset every time; if the prompt or files contain text a network filter may block (e.g. a PHP shell_exec call), that is the likely cause". The hint names the function without its parenthesis on purpose: the call form itself trips such a filter, so this README and `retry.mjs` could not be sent to the model when they quoted it. Other 502s and 503s keep the normal cap.
- no response headers arrive within 180 s (`WARRIORGPT_HEADER_TIMEOUT_MS`; it must stay above the gateway's own 30 s wait for a free slot plus the time a long prompt takes to start), or the stream sends nothing for 120 s (`WARRIORGPT_IDLE_TIMEOUT_MS`, reset on every chunk). These share the 504 cap of 2 retries. There is no limit on the total time a stream may run.
- the connection fails (`fetch failed`, `ECONNRESET`, `ECONNREFUSED`, `socket hang up`, `terminated`), before the reply or in the middle of it. Requests are stateless, so the retry starts over. Certificate errors are not retried.
- the stream is cut short: the gateway's `upstream_stream_incomplete` error event, a stream that closes without a finish reason, or one whose finish reason is anything but `stop`, `length` or `tool_calls` (for example `incomplete`). Nothing from a cut reply is used.

A server's `x-should-retry: true` or `false` header overrides all of this. The wait is the server's `retry-after-ms` or `Retry-After` (seconds, fractions too, or an HTTP date) or the backoff, whichever is longer. The backoff starts at 1 s and doubles, up to 30 s, with jitter. Each retry is logged to `log_file`, to stderr, and to a job's log, for example `--- WarriorGPT: 429 concurrency_limit_exceeded: Too many concurrent requests for this API key (limit 6). ...; retry 1 of 5 in 5.0 s`. When the retries run out, the error carries the server's message and says how many tries it took. A slot is released while a request waits to retry.

Models:

- `local.qwen3.8-27b`: 262k context, best general coder (default)
- `local.gpt-oss-120b`: 131k context, stronger reasoning, slower
- `local.laguna-s-2.1`: 131k context; may not be reachable on the gateway yet
- `local.gemma-4-31b`: 131k context

## Configuration

| Variable | Purpose |
|---|---|
| `WARRIORGPT_API_KEY` | API key. If unset, the server reads the `warriorgpt-api-key` item from the macOS Keychain or the Linux Secret Service. |
| `WARRIORGPT_MODEL` | Default model when a call does not pass `model`. |
| `WARRIORGPT_MAX_CONCURRENCY` | WarriorGPT requests in flight at once, shared by every job and every `warriorgpt-mcp` and `warriorgpt-ask` on the machine. Default 6; 0 turns the limit off. The `--max-concurrency` flag overrides it. |
| `WARRIORGPT_MAX_JOBS` | Jobs the MCP server runs at once; the rest queue. Default 3. |
| `WARRIORGPT_MAX_OPENCODE_JOBS` | OpenCode jobs the MCP server runs at once; the rest queue. Default 2. |
| `WARRIORGPT_JOBS_DIR` | Where the MCP server writes its job state files (see [Job state files](#job-state-files)). Default `jobs` in the state directory; `off` writes none. |
| `WARRIORGPT_MAX_RETRIES` | Times a request is sent again after a 429, a dropped connection or a cut stream. Default 5; 0 turns retries off. |
| `WARRIORGPT_RETRY_BASE_MS` | First retry backoff in ms, doubled on each retry up to 30 s. Default 1000. |
| `WARRIORGPT_HEADER_TIMEOUT_MS` | How long to wait for response headers before the try counts as timed out and is retried. Default 90000. |
| `WARRIORGPT_IDLE_TIMEOUT_MS` | How long a stream may go without a chunk before it counts as stalled and is retried. Default 120000. |

Pass variables at registration with `claude mcp add ... -e WARRIORGPT_MODEL=local.gpt-oss-120b -- ...`. Avoid passing the API key this way: Claude Code stores it in plain text in its config file.

## Usage log

Each call appends `{ts, session, model, in, out}` to `usage.jsonl` in the state directory, where `session` is the Claude Code session id. While a request is running, an `active-<session>` file exists there. Runs through `warriorgpt-delegate` append the same record with `via: "opencode"`. A status line script can read both to show WarriorGPT activity and token totals.

The state directory is `~/.local/share/warriorgpt-mcp` on macOS and Linux, and `%LOCALAPPDATA%\warriorgpt-mcp` on Windows.

## Compared with OpenCode

The npm install includes `warriorgpt-delegate`, the runner behind `start_opencode_job`: it checks the model answers, runs OpenCode in a git worktree with a sealed config that can reach only WarriorGPT, lets the worker stop and ask questions, and writes `summary.json` and `report.md` in its run folder. `start_opencode_job` starts it from the MCP server, so no Claude subagent is needed to brief and check it. You can also run it from a shell, or from an OpenCode subagent; [docs/opencode-subagent.md](docs/opencode-subagent.md) covers setup and the subagent route.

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

## Getting good results

What made jobs pass, from runs on real projects:

- Write the acceptance tests first, and pass them as `check`. With tests that state the behaviour, jobs often pass in under a minute.
- Split a big module into small tasks, each with the exact `files` it may change and the `context_files` it needs. One function or class per call beats one call per feature.
- Review the diff: a passing check is not a review. Passing jobs still shipped sizes in GB labelled as MB, deleted entries while iterating a directory, leaked a file descriptor, copied 17 MB per call for nothing, and failed mypy. Run the linters and type checks the tests do not, and read the code.
- If a result has a `warning:` line, fix that first: retrying the same call will fail the same way.

## Telling Claude when to use it

Claude sees the tool description, but works best with a short rule in your `CLAUDE.md`, for example:

> Use `ask_warriorgpt` for small, fully specified code generation (boilerplate, a straightforward function, tests for existing code). Attach inputs with `context_files`; set `output_file` for one new file, or list every file to create or change in `files`; then read and check the result. Split mixed tasks so the mechanical part still goes to WarriorGPT. Keep design, debugging, and subtle logic with Claude.

### Per session: the `waynestate` plugin and `/warriorgpt`

The repo is also a Claude Code plugin marketplace. Its `waynestate` plugin adds `/warriorgpt`, which turns WarriorGPT mode on or off in the current session, in the terminal, an IDE or the desktop app:

```
claude plugin marketplace add chrispelzer/claude-warriorgpt-mcp
claude plugin install waynestate@waynestate
```

Then type `/waynestate:warriorgpt` (plain `/warriorgpt` works too) to flip the mode, or add `on` or `off`. Sessions start with the mode off.

While the mode is on:

- Claude gets [`warriorgpt-mode.md`](warriorgpt-mode.md) as context. It gets the file again when the session is resumed or compacted.
- A hook blocks Claude's own code edits: Edit, Write, MultiEdit, NotebookEdit and PhpStorm's editing tools. Markdown and `.txt` files, `~/.claude` and temp folders are still allowed. Claude has to delegate the code instead. Set `WARRIORGPT_ALLOW_EDITS=1` to lift the block.

Turning the mode off lifts the block at once and tells Claude to work as usual.

The mode is kept per session, as marker files in `~/.claude/warriorgpt/sessions/` (markers older than 30 days are cleared). A status line can check for `~/.claude/warriorgpt/sessions/<session id>` to show the mode.

Start a session with `WARRIORGPT_MODE=on` set to have the mode on from the start, for example `alias claude-warriorgpt='WARRIORGPT_MODE=on claude'`.

### Only in some sessions: a `claude-warriorgpt` alias

A rule in `CLAUDE.md` applies to every session. Without the plugin, you can still delegate only when you choose to: put the rule in its own file and start Claude Code with it appended to the system prompt. This gives the same mode prompt but no edit block. Plain `claude` sessions are unaffected.

1. Copy [`warriorgpt-mode.md`](warriorgpt-mode.md), which the npm install includes, to `~/.claude/`. It tells Claude which tasks to send to WarriorGPT and which to keep. Edit your copy to taste; rerun the copy after an update to pick up changes.

   macOS and Linux:

   ```
   cp "$(npm root -g)/claude-warriorgpt-mcp/warriorgpt-mode.md" ~/.claude/
   ```

   Windows (PowerShell):

   ```
   Copy-Item "$(npm root -g)\claude-warriorgpt-mcp\warriorgpt-mode.md" "$HOME\.claude\"
   ```

2. Add the alias to your shell config.

   macOS and Linux (`~/.zshrc` or `~/.bashrc`):

   ```
   alias claude-warriorgpt='claude --append-system-prompt-file ~/.claude/warriorgpt-mode.md'
   ```

   Windows (PowerShell profile; open it with `notepad $PROFILE`):

   ```
   function claude-warriorgpt { claude --append-system-prompt-file "$HOME\.claude\warriorgpt-mode.md" @args }
   ```

3. Open a new terminal and run `claude-warriorgpt`. Other arguments pass through, so `claude-warriorgpt --continue` works as usual.

If you also set up the [OpenCode subagent](docs/opencode-subagent.md), the same mode file is a good place for its rule, so the subagent is only used in these sessions too.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| "No WarriorGPT API key" | The key is not set where the server looks. Redo install step 1, then restart Claude Code from a new terminal. |
| `secret-tool: command not found` (Linux) | Install `libsecret-tools` (Debian/Ubuntu) or `libsecret` (Fedora/Arch), or use `WARRIORGPT_API_KEY` instead. |
| WarriorGPT 401 | The key is wrong or revoked. Create a new one and store it again. |
| WarriorGPT 500 on one model | That model is down on the gateway. Try another `model`. |
| 429 `concurrency_limit_exceeded` after retries | Something else is using the same key at the same time. Lower `WARRIORGPT_MAX_CONCURRENCY`, or wait. |
| 429 / `quota_exceeded` | Rate limit or quota. Quota denials are not retried. Wait, or let Claude do the task. |
| `/mcp` shows warriorgpt failed (Windows) | The server was registered without `cmd /c`. Remove it with `claude mcp remove warriorgpt` and redo install step 3. |
| `/mcp` shows warriorgpt failed | `warriorgpt-mcp` is not on Claude Code's PATH, often after switching Node versions. Reinstall, or register the full path from `which warriorgpt-mcp` (`where warriorgpt-mcp` on Windows). |

## Credits

The `warriorgpt-delegate` runner, its worker rules, and the dispatcher version of `warrior-coder` are adapted from a PowerShell setup by [adammpkins](https://github.com/adammpkins).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
