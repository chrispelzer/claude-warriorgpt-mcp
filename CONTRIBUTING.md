# Contributing

Contributions are welcome. Bug reports, fixes, and docs are all useful.

## Setup

- Node 22 or newer.
- The project is plain Node with no npm dependencies. Keep it that way. Use only `node:` built-in modules.
- Do not add runtime or dev dependencies without opening an issue first.

Clone the repo, then run:

```
npm test
```

There is no build step and no `npm install` needed.

To try local changes in Claude Code, from the clone run:

```
npm install -g .
```

Reinstall after changes, then start a new Claude Code session and check `/mcp`.

## Layout

- `bin/warriorgpt-mcp.mjs`: the MCP server (stdio JSON-RPC) providing `ask_warriorgpt` and the job tools.
- `lib/jobs.mjs`: background jobs for the server (queue, status, cancel, results kept for an hour).
- `lib/limit.mjs`: the request limit shared by every job and, through lock files, every process on the machine.
- `lib/retry.mjs`: when a request is sent again (429, dropped connection, cut stream) and how long to wait.
- `bin/warriorgpt-delegate.mjs`: runner that hands tasks to OpenCode workers in a git worktree.
- `lib/common.mjs`: shared API base, default model, API key lookup, state paths.
- `delegate/`: worker rules (`WORKER_RULES.md`) and the OpenCode agent definitions (`opencode/agents/`) the runner uses.
- `warriorgpt-mode.md`: the system prompt appended by the `claude-warriorgpt` alias.
- `docs/`: the reference behind the README (the `ask_warriorgpt` tool, jobs, retries, the benchmark), the agent setup guide and the OpenCode subagent guide.
- `test/`: `node:test` suites.

`server.test.mjs` runs the server as a child process with `test/mock-fetch.mjs` preloaded via `--import`. It replaces `fetch` with a canned WarriorGPT reply, so tests never call the real API and need no API key.

`delegate.test.mjs` uses `test/fake-opencode.mjs` in place of `opencode run`.

Tests point `HOME`, `USERPROFILE`, and `LOCALAPPDATA` at a temp dir so the usage log stays out of the real home directory.

## Tests

Add or update tests for behavior changes. Follow the existing helpers in the sibling test file.

CI runs `npm test` on ubuntu, macos, and windows with Node 22, 24, and 26 in GitHub Actions (`.github/workflows/test.yml`). Code must work on all three OSes. Watch:

- path separators
- Windows line endings: files with CRLF must keep them
- npm installs commands on Windows as `.cmd` files

## Docs

If a change makes `README.md` or a file in `docs/` wrong, update it in the same pull request. Keep `warriorgpt-mode.md` and docs ASCII-only too.

## Commits and pull requests

Use Conventional Commits subjects:

```
type(scope): summary
```

For example: `feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `ci:`, `chore:`.

Keep the body to a few lines on why. One concern per commit.

Branch off `main`, open a pull request against `main`, and make sure `npm test` passes.

Keep code comments short, and add them only when the why is not obvious.

Add a line under "Unreleased" in `CHANGELOG.md` for anything a user would notice.

## Releasing

Releases are git tags; there is no npm publish. In one pull request:

1. Bump `version` in `package.json` (semver: a new tool or flag is a minor bump, fixes only a patch). The server reports this version in `initialize`.
2. In `CHANGELOG.md`, turn "Unreleased" into `## X.Y.Z (date)` and start a new, empty "Unreleased" above it.
3. Change the `#vX.Y.Z` pin in the README's install step.

After it merges, tag the merge commit and make the release from that changelog section:

```
git tag -a vX.Y.Z -m vX.Y.Z && git push origin vX.Y.Z
gh release create vX.Y.Z --title vX.Y.Z --notes-file <the section as a file>
```

## Reporting issues

Include:

- OS
- Node version from `node --version`
- how the server was registered, such as the `claude mcp add ...` command, without the key
- the model used
- the error text

Never paste your WarriorGPT API key into an issue or log.

## License

Contributions are under the MIT license. See [LICENSE](LICENSE).
