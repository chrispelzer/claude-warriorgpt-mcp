# Background and OpenCode jobs

An MCP tool call blocks until it returns. A checked task can run for several minutes, longer than an MCP client waits on one call. For anything with `check`, use the job tools instead of `ask_warriorgpt`.

## Job tools

`start_warriorgpt_job` takes the same arguments as `ask_warriorgpt`. It starts the run in the server process and returns a `job_id` at once. Bad arguments (for example `check` without `files`) fail here, not later. It also takes `opencode_fallback` (default true). When the check never passes, the same job hands the task to an OpenCode worker (see [OpenCode jobs](#opencode-jobs)).

`start_opencode_job` starts an OpenCode coding agent on WarriorGPT in a git worktree and returns a `job_id` at once. See [OpenCode jobs](#opencode-jobs).

`get_warriorgpt_job_status` takes a `job_id`. It gives the state, the time elapsed, progress, the job it waits for, the last log lines, and `next_poll_s`.

The state is one of:

| State |
|---|
| `queued` |
| `running` |
| `cancelling` |
| `done` |
| `failed` |
| `cancelled` |

Progress covers:

- one-shot replies
- the latest tool-loop step
- request retries
- `next_retry: {attempt, of, reason, at}` while a retry is waiting

When it is queued behind one, it gives the job it waits for (`waiting_for`). It gives the last `log_lines` log lines (default 15, max 100). With no `job_id` it lists every job.

`get_warriorgpt_job_result` gives the result of a finished job, in the same shape `ask_warriorgpt` returns: the text, `isError`, and `structuredContent` with `ok`, `fallback` and `attempts` when the check never passed. An OpenCode job answers with `structuredContent` `{ok, kind: "opencode", exit, status, name, branch, worktree, base_sha, commits, run_dir, needs_input}`. A job that has not finished answers with its state instead.

`cancel_warriorgpt_job` stops the job's requests and checks and puts every file it may change back as it was. For an OpenCode job it stops the worker. Its worktree and any commits stay where they are, unmerged. A queued job is dropped at once. A running one usually stops within a second or two, and the call waits up to 5 s for that.

The status and result tools take `wait_s` (at most 30). The call waits that long for the job to finish, and answers as soon as it does. The tool descriptions ask the model to poll about every 30 s (15 s in the first minute, 60 s after five minutes) and to do other work in between.

## Limits and queueing

Jobs live in the server process.

- At most three run at once (`WARRIORGPT_MAX_JOBS`). The rest queue, up to 20.
- A job whose `files` or `output_file` overlap those of a running job, or of a job queued before it, waits until that job finishes. A job that misses restores its files from its own snapshot, which would wipe the other job's edits.
- Finished jobs are kept for an hour.
- When the client disconnects, running jobs are cancelled and their files restored, since nobody is left to read the results. A plain `ask_warriorgpt` call still in flight finishes as before.
- On SIGTERM or SIGINT the server cancels every run, jobs and plain calls alike, waits for their files to be restored (at most 10 s), and then exits.
- Each job also leaves a small state file on disk for dashboards (see [Job state files](#job-state-files)).

## Job state files

A dashboard or another tool cannot ask the server process what runs. Each job therefore also has a state file, `jobs/<job_id>.json` in the state directory (`%LOCALAPPDATA%\warriorgpt-mcp` on Windows, `~/.local/share/warriorgpt-mcp` elsewhere).

It is written when the job is queued, when it starts, when it names its OpenCode worker, and when it finishes. It is always whole (written to a temporary name, then renamed). It is removed when the server forgets the job an hour after it finished. A server that died leaves its files behind. The next server to start removes the ones older than a day.

```json
{ "v": 1, "id": "oc-5d504358", "kind": "opencode", "name": "fix-login", "dir": "/home/me/app", "mode": "write",
  "model": null, "state": "running", "created": "2026-11-29T21:14:16.000Z", "started": "2026-11-29T21:14:16.010Z",
  "finished": null, "updated": "2026-11-29T21:14:17.500Z", "server_pid": 41056, "host": "my-pc", "session": "<claude code session id>",
  "worker": { "name": "fix-login", "model": "warriorgpt/local.qwen3.8-27b", "mode": "write", "run_dir": "<state dir>/runs/app/fix-login" },
  "exit": null, "ok": null, "error": null }
```

- `kind` is `ask` (`start_warriorgpt_job`) or `opencode`.
- `state` is the job state the status tool reports.
- `model` is the one the call named (null: the default).
- `worker` is the OpenCode worker once it has started (an ask job gets one when it falls back).
- `exit` and `ok` come from the result.

A file never holds the prompt, the brief, file contents or the log. A reader should treat a job whose `server_pid` is gone on `host` as ended. Set `WARRIORGPT_JOBS_DIR` to another folder, or to `off` for none.

## Waiting without polling

Polling `get_warriorgpt_job_status` costs a tool call per poll. Instead, run `warriorgpt-wait <job_id>` in the background (Claude Code: Bash with `run_in_background`) and keep working: it reads the state files, prints one line per job as it settles, and exits when the job ends, so you get one notification. It gives up when the job's server process is gone or after `--timeout` (default 60 min), so it never holds a shell.

```sh
warriorgpt-wait <job_id>
```

## Progress and the CLI

A `tools/call` that carries `_meta.progressToken` gets `notifications/progress` messages while `ask_warriorgpt` runs. It gets one for each reply, tool-loop step or retry. The message is short, like `1 one-shot reply, fix step 4 of 30`. Clients that reset their tool timeout on progress can then wait out a checked call. Unknown tool names, both MCP tools and the tool loop's tools, are answered with the list of real ones.

The `warriorgpt-ask` CLI with the Bash tool's `run_in_background` still works. Claude keeps working, gets notified when it exits, reads the summary and the JSON line, and reviews `git diff`:

```sh
warriorgpt-ask --prompt-file /tmp/brief.md --files src/a.js,test/a.test.js --check "npm test" --cwd "$PWD"
```

## OpenCode jobs

`start_opencode_job` runs `warriorgpt-delegate` (see [docs/opencode-subagent.md](opencode-subagent.md)) in the server process. It runs an OpenCode agent on a WarriorGPT model. The agent reads the repo, edits files, runs commands and commits its work. It needs OpenCode installed (steps 1 and 2 of [docs/opencode-subagent.md](opencode-subagent.md)). No OpenCode provider setup is needed, and none of yours is used. The worker is sealed. Its OpenCode config names only the WarriorGPT provider and leaves out your own config, plugins and logins, so it cannot spend an OpenCode Go or other subscription. Its one plugin is the package's [delete guard](#the-delete-guard).

| Argument | Meaning |
|---|---|
| `dir` | Absolute path of the project (required). Write mode needs a git repository. |
| `brief` | The task. It must stand alone: the worker sees only this, the files under `dir` and any `instructions` files. |
| `mode` | `write` (default): edit and commit on branch `dl/<name>` in a worktree under the state directory. `read`: only read and report. |
| `name` | Task name (lower-case letters, digits, dashes); made up when left out. A reply needs it. |
| `reply` | With `name` and `dir`, answers the worker's questions and continues the same session. |
| `model` | WarriorGPT model id. Default `local.qwen3.8-27b`. |
| `timeout_min` | Minutes before the worker is stopped. Default 30, max 240. |
| `instructions` | Absolute paths of extra instruction files. |
| `include_uncommitted` | Default true. The worktree starts from a snapshot commit of your uncommitted and untracked (not ignored) work, built in a temporary index, so your own index, HEAD and files are never touched. The result then says to bring over only the worker's commits with `git cherry-pick <snapshot>..dl/<name>`. |

Poll it with the same job tools, about every 60 s. A task usually takes 1 to 10 minutes. At most two OpenCode jobs run at once (`WARRIORGPT_MAX_OPENCODE_JOBS`), since each holds a worktree.

### Exit codes

`exit` in the result is the delegate's exit code.

| Exit | Meaning |
|---|---|
| 0 | Done. Review the diff it names, then merge yourself. The worker never merges or pushes. |
| 4 | The worker asked questions. `needs_input: true`, not an error. Answer with `reply`. |
| 9 | No change made. |
| 8 | Timed out. |
| 3 | WarriorGPT unreachable. |
| 1 or 10 | Failed or partial. |

### Fallback from a checked job

When a `start_warriorgpt_job` with a check never passes, every file is restored. Unless `opencode_fallback` is false, the same job starts an OpenCode worker on branch `dl/fb-<id>` in the repository that holds the files. The brief is made from the prompt, the files, the check and the last failure. The job stays running until the worker finishes. Its result carries `fallback: "opencode"`, the ask's `attempts`, and the worker's result under `opencode`; the text has both. A folder outside git skips the fallback and says so.

### The delete guard

Every worker runs with a small OpenCode plugin, [`delegate/opencode/plugins/delete-guard.js`](../delegate/opencode/plugins/delete-guard.js). It reads each shell command before it runs. [`lib/delete-guard.mjs`](../lib/delete-guard.mjs) holds the rules. It refuses:

- a recursive delete whose target is outside the worker's worktree (or its run folder), or is the worktree root itself: `rm -r`/`-rf`/`--recursive`, `find ... -delete` and `find ... -exec rm`, `rd /s` and `rmdir /s`, `Remove-Item -Recurse` and its aliases, `rimraf`, `git clean` run outside the worktree, and `shutil.rmtree`, `fs.rmSync(..., { recursive: true })` or `rimraf` in `node -e` and `python -c` code. It follows `cd`, `bash -c`, `powershell -Command`, `cmd /c` and `$(...)`.
- any of those whose target is a drive or is named like one (`C:`, `C:\`, `/c`, `/`, `C:*`, a name holding U+F03A, the character Git Bash stores for `:`), or that would walk into a folder named like one.
- any of those whose target cannot be known (a variable, command substitution, `xargs` input, pipeline input to `Remove-Item`), so the worker writes the literal path instead.
- a link inside the worktree whose real path is outside it.
- on Windows, a `docker run` or `docker create` with `-v` or `--mount` that does not set `MSYS_NO_PATHCONV=1` in the same command, or whose host path has a backslash. Git Bash rewrites those paths, and a backslash path can leave a folder named `C:` in the worktree.

`rm -rf node_modules`, `rm -rf ./build`, `rm -rf "$PWD/tmp"` and `MSYS_NO_PATHCONV=1 docker run -v "C:/path/to/worktree:/work" ...` run as before. The worker agent's own permissions still deny the plain `rm -rf <path>` spelling, as they always did.

A refusal is a tool error that names the rule and the allowed form, so the worker can retry correctly. It is logged as one JSON line (time, job, command, rule, target) in `guard.jsonl` in the state directory. The worker rules say the same in one paragraph, and tell the worker to stop with `NEEDS_INPUT` rather than delete a drive-named folder.

The guard is a parser, not a sandbox. It does not see a script the worker writes to a file and then runs, or deletes in languages other than shell, PowerShell, cmd, Node and Python inline code.
