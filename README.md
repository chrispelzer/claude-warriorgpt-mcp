# claude-warriorgpt-mcp

An MCP server that lets [Claude Code](https://code.claude.com/) hand coding work to Wayne State's [WarriorGPT](https://warriorgpt.wayne.edu/). Claude stays in charge of the session on your Claude plan; the work it sends over runs on WarriorGPT, so routine code generation doesn't count against your Claude usage.

Plain Node, no dependencies. Works on macOS, Linux and Windows.

## Requirements

- Claude Code
- Node 22 or newer
- A WarriorGPT API key from https://warriorgpt.wayne.edu/developer/api-key
- [OpenCode](https://opencode.ai/), only for `start_opencode_job` and the automatic fallback (steps 1 and 2 of [docs/opencode-subagent.md](docs/opencode-subagent.md)). None of your own OpenCode providers or subscriptions are used.

## Install

The easy way: tell Claude Code "Follow the setup instructions at https://github.com/chrispelzer/claude-warriorgpt-mcp/blob/main/docs/agent-setup.md". It skips anything already done and stops for the parts only you can do, like entering your API key.

By hand:

1. Store your API key. The server checks `WARRIORGPT_API_KEY` first, then the system keyring on macOS and Linux.

   **macOS** (Keychain). Paste the key at the hidden prompt (`-w` must come last):

   ```
   security add-generic-password -U -a "$USER" -s warriorgpt-api-key -w
   ```

   **Linux** (Secret Service; `secret-tool` is in the `libsecret-tools` or `libsecret` package):

   ```
   secret-tool store --label="WarriorGPT API key" service warriorgpt-api-key
   ```

   **Windows** (user environment variable). In PowerShell, paste the key at the prompt, then open a new terminal:

   ```
   [Environment]::SetEnvironmentVariable('WARRIORGPT_API_KEY', (Read-Host 'WarriorGPT API key'), 'User')
   ```

   Exporting `WARRIORGPT_API_KEY` from your shell profile also works, as long as Claude Code starts from that shell.

2. Install the server at the latest [release](https://github.com/chrispelzer/claude-warriorgpt-mcp/releases):

   ```
   npm install -g github:chrispelzer/claude-warriorgpt-mcp#v1.1.0
   ```

   Drop `#v1.1.0` to get the newest commit on `main`.

3. Register it with Claude Code for all projects.

   macOS and Linux:

   ```
   claude mcp add --scope user warriorgpt -- warriorgpt-mcp
   ```

   Windows (npm installs a `.cmd` file, which needs `cmd /c`):

   ```
   claude mcp add --scope user warriorgpt -- cmd /c warriorgpt-mcp
   ```

4. Start a new Claude Code session and check that `/mcp` shows `warriorgpt` as connected.

To update, rerun the `npm install -g` command with the new tag. [CHANGELOG.md](CHANGELOG.md) lists what changed. If you use a Node version manager (asdf, nvm, fnm), reinstall after switching Node versions.

## Tools

| Tool | Use it for |
|---|---|
| `ask_warriorgpt` | A quick call: generate a file, edit a few named files, or answer a question about attached files. Blocks until done. |
| `copy_files` | An unchanged copy of an existing file, such as an upstream file downloaded to a scratch folder, placed in the project byte for byte, without the content passing through Claude or a model. |
| `start_warriorgpt_job` | The same thing in the background, for anything with a `check` (a test command). Hands the task to OpenCode by itself if the check never passes. |
| `start_opencode_job` | A real code change. Runs an OpenCode agent on WarriorGPT in a git worktree, where it can read the repo, run tests and commit on a `dl/<name>` branch for you to review and merge. |
| `get_warriorgpt_job_status`, `get_warriorgpt_job_result`, `cancel_warriorgpt_job` | Poll, read and stop jobs. |

The big win is `context_files`, `output_file` and `files`: file contents go from disk to WarriorGPT and back without passing through Claude. Claude should still read the result.

Details:

- [docs/ask-warriorgpt.md](docs/ask-warriorgpt.md): every argument, how edits are applied, the check and tool loop, `verify`, and the `warriorgpt-ask` CLI
- [docs/jobs.md](docs/jobs.md): background jobs, job state files, waiting for jobs with `warriorgpt-wait`, OpenCode jobs and the delete guard
- [docs/retries.md](docs/retries.md): retries and the shared request limit
- [docs/benchmark.md](docs/benchmark.md): the check loop vs. OpenCode on six tasks
- [docs/opencode-subagent.md](docs/opencode-subagent.md): installing OpenCode and running `warriorgpt-delegate` yourself

## Models

- `local.qwen3.8-27b`: 262k context, best general coder (default)
- `local.gpt-oss-120b`: 131k context, better reasoning, slower
- `local.laguna-s-2.1`: 131k context
- `local.gemma-4-31b`: 131k context

## Getting good results

- Write the tests first and pass them as `check`. With tests that spell out the behavior, jobs often pass in under a minute.
- Keep tasks small: one function or class per call, with the exact `files` it may change and the `context_files` it needs.
- Review the diff. A passing check isn't a review: passing jobs have still mixed up MB and GB, deleted entries while looping over a folder, leaked file handles and failed mypy.
- If a result has a `warning:` line, fix that first. Retrying the same call fails the same way.

## Telling Claude when to use it

Claude sees the tool descriptions, but does better with a short rule in your `CLAUDE.md`, for example:

> For a WarriorGPT code change, use `start_opencode_job` and poll it. For a small change with a check where you can name every file, `start_warriorgpt_job` is faster and lighter. Use `ask_warriorgpt` only for quick, unchecked calls and narrow questions about named files. Keep design, debugging and subtle logic with Claude.

A rule in `CLAUDE.md` applies to every session. To turn it on only when you want it, use the plugin or the alias below.

### Per session: the `waynestate` plugin and `/warriorgpt`

This repo is also a Claude Code plugin marketplace. Its `waynestate` plugin adds `/warriorgpt`, which turns WarriorGPT mode on or off in the current session (terminal, IDE or desktop app):

```
claude plugin marketplace add chrispelzer/claude-warriorgpt-mcp
claude plugin install waynestate@waynestate
```

Type `/warriorgpt` (or `/waynestate:warriorgpt`) to flip it, or add `on` or `off`. Sessions start with it off.

While it's on:

- Claude gets [`warriorgpt-mode.md`](warriorgpt-mode.md) as context, and again after a resume or compact.
- A hook blocks Claude's own code edits (Edit, Write, MultiEdit, NotebookEdit and PhpStorm's edit tools), so it has to delegate. Markdown and `.txt` edits are allowed up to 40 lines at a time: enough for notes and small fixes, while doc rewrites get delegated too. Anything in `~/.claude` or a temp folder is allowed. `WARRIORGPT_ALLOW_EDITS=1` lifts the block.

The mode is stored per session as a marker file in `~/.claude/warriorgpt/sessions/`, which a status line can check. Markers older than 30 days are cleared. Start a session with `WARRIORGPT_MODE=on` to have it on from the start, e.g. `alias claude-warriorgpt='WARRIORGPT_MODE=on claude'`.

### Without the plugin: a `claude-warriorgpt` alias

Same mode prompt, no edit block. Plain `claude` sessions are unaffected.

1. Copy [`warriorgpt-mode.md`](warriorgpt-mode.md) (included in the npm install) to `~/.claude/`. Edit your copy to taste, and copy it again after an update.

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

   Windows (PowerShell profile; `notepad $PROFILE`):

   ```
   function claude-warriorgpt { claude --append-system-prompt-file "$HOME\.claude\warriorgpt-mode.md" @args }
   ```

3. Open a new terminal and run `claude-warriorgpt`. Other arguments pass through, so `claude-warriorgpt --continue` works.

If you also use the [OpenCode subagent](docs/opencode-subagent.md), put its rule in the same mode file.

## Configuration

| Variable | Purpose |
|---|---|
| `WARRIORGPT_API_KEY` | API key. If unset, read from the `warriorgpt-api-key` item in the macOS Keychain or Linux Secret Service. |
| `WARRIORGPT_MODEL` | Default model. |
| `WARRIORGPT_MAX_CONCURRENCY` | Requests in flight at once, shared by every `warriorgpt-mcp` and `warriorgpt-ask` on the machine. Default 6; 0 turns it off. `--max-concurrency` overrides it. |
| `WARRIORGPT_MAX_JOBS` | Jobs running at once; the rest queue. Default 3. |
| `WARRIORGPT_MAX_OPENCODE_JOBS` | OpenCode jobs running at once. Default 2. |
| `WARRIORGPT_JOBS_DIR` | Where [job state files](docs/jobs.md#job-state-files) go. Default `jobs` in the state directory; `off` for none. |
| `WARRIORGPT_MAX_RETRIES` | Retries after a 429, dropped connection or cut stream. Default 5; 0 turns them off. |
| `WARRIORGPT_RETRY_BASE_MS` | First retry backoff in ms, doubling up to 30 s. Default 1000. |
| `WARRIORGPT_HEADER_TIMEOUT_MS` | How long to wait for response headers before retrying. Default 180000. |
| `WARRIORGPT_IDLE_TIMEOUT_MS` | How long a stream can go quiet before retrying. Default 120000. |

Pass variables at registration with `claude mcp add ... -e WARRIORGPT_MODEL=local.gpt-oss-120b -- ...`. Don't pass the API key that way: Claude Code saves it in plain text in its config.

## Usage log

Each call appends `{ts, session, model, in, out}` to `usage.jsonl` in the state directory, with the Claude Code session id. An `active-<session>` file exists while a request runs. `warriorgpt-delegate` runs add the same record with `via: "opencode"`. A status line script can read both.

The state directory is `~/.local/share/warriorgpt-mcp` on macOS and Linux, and `%LOCALAPPDATA%\warriorgpt-mcp` on Windows.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| "No WarriorGPT API key" | The key isn't where the server looks. Redo install step 1, then restart Claude Code from a new terminal. |
| `secret-tool: command not found` (Linux) | Install `libsecret-tools` (Debian/Ubuntu) or `libsecret` (Fedora/Arch), or use `WARRIORGPT_API_KEY`. |
| WarriorGPT 401 | The key is wrong or revoked. Make a new one and store it again. |
| WarriorGPT 500 on one model | That model is down. Try another `model`. |
| 429 `concurrency_limit_exceeded` after retries | Something else is using the same key. Lower `WARRIORGPT_MAX_CONCURRENCY`, or wait. |
| 429 / `quota_exceeded` | Rate limit or quota; not retried. Wait, or let Claude do it. |
| `/mcp` shows warriorgpt failed (Windows) | Registered without `cmd /c`. Run `claude mcp remove warriorgpt` and redo install step 3. |
| `/mcp` shows warriorgpt failed | `warriorgpt-mcp` isn't on Claude Code's PATH, often after switching Node versions. Reinstall, or register the full path from `which warriorgpt-mcp` (`where` on Windows). |

## Credits

The `warriorgpt-delegate` runner, its worker rules and the dispatcher version of `warrior-coder` are adapted from a PowerShell setup by [adammpkins](https://github.com/adammpkins).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
