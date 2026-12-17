# Changelog

## Unreleased

## 1.2.0 (2026-12-16)

### Added

- `warriorgpt-wait`: wait for WarriorGPT jobs without polling. It reads the job state files and exits when the named jobs end, printing one line per job as it settles (`<id> <name or kind>: <state>`, plus ` (exit N)` and the error when set); exit 0 when every job is done, 1 when any failed, was cancelled, is missing or is orphaned (its server process is gone on this host), 2 when `--timeout` (default 60 min) passes. Run it in the background (Bash with `run_in_background`) and you get one notification instead of a poll per minute; it gives up when the server process is gone, so it never holds a shell. `WARRIORGPT_JOBS_DIR=off` refuses with exit 64.
- Results to review without `git diff`: a written file that came straight from one of the attached `context_files` (a single trailing newline ignored) gets an `(identical to <path>)` note on its summary line, and a new `diff` argument (`--diff` on the CLI, default false) appends a unified diff of every changed file to the end of the success result (three lines of context, capped at 300 lines, new files diffed against empty, a file identical to a context file listed with its diff skipped). Failure results carry no diff.
- A delete guard for OpenCode workers. Every `warriorgpt-delegate` worker loads a packaged OpenCode plugin that refuses a recursive delete (`rm -r`, `find -delete`, `find -exec rm`, `rd /s`, `Remove-Item -Recurse`, `rimraf`, `git clean`, `rmtree` and `rmSync` in inline code) whose target is outside its worktree or run folder, is a drive or named like one (`C:`, `/c`, `/`, `C:*`), cannot be resolved, or would walk into a drive-named folder; and, on Windows, a `docker run -v` or `--mount` without `MSYS_NO_PATHCONV=1` or with a backslash host path. Refusals name the rule and the allowed form, and are logged to `guard.jsonl` in the state directory. The worker rules gained a paragraph saying the same. This follows a worker that turned a stray folder named `C:` back into the real drive with `find 'C:' ... -exec rm -rf {} +` and deleted most of `AppData\Local`.
- Job state files: the MCP server writes one small JSON file per job to `jobs/<job_id>.json` in the state directory (kind, name, dir, model, state, times, the server pid, the OpenCode worker and run folder, exit), so a dashboard outside the server process can see which jobs run. They never hold the prompt, brief, file contents or log. `WARRIORGPT_JOBS_DIR` moves them; `off` turns them off.
- A `waynestate` Claude Code plugin, installable from this repo as a marketplace, with `/warriorgpt` (or `/waynestate:warriorgpt`, optionally `on` or `off`) to turn WarriorGPT mode on or off in the current session, including the desktop app and IDEs. While it is on, Claude gets `warriorgpt-mode.md` as context and a hook blocks its own code edits, and Markdown or `.txt` edits that add more than 40 lines, so doc rewrites get delegated too (`~/.claude` and temp folders excepted; `WARRIORGPT_ALLOW_EDITS=1` lifts it). The mode is kept per session as marker files in `~/.claude/warriorgpt/sessions/`, and `WARRIORGPT_MODE=on` starts a session with it on.
- `copy_files`: copy existing local files into place byte for byte, such as an upstream file downloaded to a scratch folder, without the content passing through Claude or a model. Takes up to 100 `{from, to}` pairs of absolute local paths; every copy is checked before any is made (each source must exist and be a regular file, and no target may exist unless `overwrite` is true), parent folders are created, and the result names each copy with its line count, `overwrote` when it replaced a file.

## 1.1.0 (2026-11-24)

The first tagged release. Install it with `npm install -g github:chrispelzer/claude-warriorgpt-mcp#v1.1.0`.

### Added

- `start_opencode_job`: the MCP server runs an OpenCode coding agent on a WarriorGPT model as a background job. The agent works in a git worktree on branch `dl/<name>` (or reads and reports with `mode: read`), and your uncommitted work comes along by default as a snapshot commit. Poll it, read it and cancel it with the existing job tools. Answer a worker's questions with `reply`. At most `WARRIORGPT_MAX_OPENCODE_JOBS` (default 2) run at once. OpenCode must be installed.
- Automatic OpenCode fallback: when a `start_warriorgpt_job` check never passes, the same job hands the task to an OpenCode worker, with a brief made from the prompt, the files, the check and the last failure. Set `opencode_fallback: false` to keep the old `fallback: opencode` answer.
- `warriorgpt-ask --keep-failed <dir>`: when the check never passes, the closest state's versions of the files are saved under `<dir>` before the restore, with a `CLOSEST.md` that says where they came from and how they scored.
- `warriorgpt-mcp` reports its real version (from `package.json`) in `initialize`.

### Changed

- `warriorgpt-delegate` is sealed to WarriorGPT. Its OpenCode config names only the WarriorGPT provider, and it leaves out your own OpenCode config, plugins, logins and other providers' API keys. A worker can therefore never run on your OpenCode Go or Zen subscription or on another provider's key.
- The `fallback: opencode` hint now points at `start_opencode_job`.
- A check that hits its timeout is no longer called a broken check. The model is told the output was cut off before the runner's summary, what usually causes a hang, and, in the tool loop, to run one failing test file itself to see why.

### Fixed

- The tool loop stops after 3 refused edits to files outside `files`, and names them. Before, it ran to the step cap on a task that needed a file it was not allowed to change.
- A check whose program is a Windows app execution alias (PowerShell 7 from the Store) is no longer refused as not found.
- The give-up hint for repeated 502 resets no longer contains the text that the network filter itself blocks. Any request that attached the README or `retry.mjs` used to be reset.
- A file deleted while an attempt copies the working tree (a lock or marker file, an editor's temp file, a build writing) is now left out of the copy instead of failing the attempt.
