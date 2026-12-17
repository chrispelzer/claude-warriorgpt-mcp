# The `ask_warriorgpt` tool

`ask_warriorgpt` sends a prompt to a WarriorGPT model and returns the reply. On its first try the model sees only what you attach, so attach everything it needs. With `check`, a missed first try gets tools to read the files in scope and run code (see [The tool loop](#the-tool-loop)).

`start_warriorgpt_job` takes the same arguments and runs in the background; see [jobs.md](jobs.md).

## `copy_files`

For an unchanged copy of an existing file, such as an upstream file downloaded to a scratch folder, `copy_files` puts it in place byte for byte, without the content passing through Claude or a model. Pass `copies` with 1 to 100 `{from, to}` pairs of absolute local paths, and `overwrite: true` to replace a target that exists. Every copy is checked before any is made: each `from` must exist and be a regular file, and without `overwrite` no `to` may exist yet. Parent folders are created as needed, and the result names each copy with its line count, saying `overwrote` when it replaced a file.

## Arguments

| Argument | What it does |
|---|---|
| `prompt` | The task or question. Required. |
| `model` | WarriorGPT model id. Default `local.qwen3.8-27b`. |
| `system` | Optional system prompt. |
| `context_files` | Absolute paths of files to attach, read-only. |
| `output_file` | Absolute path to write the reply to (overwriting it). Only a short summary comes back. |
| `files` | Absolute paths the model may create or change. Existing ones are attached and edited in place. Not with `output_file`. |
| `diff` | With `files` or `output_file`: append a unified diff of the changes (three lines of context, capped at 300 lines) to the end of the success result, so it can be reviewed without running `git diff`. Default `false`. A written file that came straight from a `context_file` is listed with its diff skipped. Failure results carry no diff. |
| `max_tokens` | Output limit for the first reply. Default 16384. A reply cut off here is an error, and nothing is written. |
| `loop_max_tokens` | Output limit for each tool-loop step. Default 8192. The loop lane and `verify` steps use 16,384. |
| `think_budget` | With `files` or `output_file`: how many tokens the first reply may spend thinking before it has written anything. Default 4096. 0 turns it off. See [Thinking limits](#thinking-limits). |
| `loop_think_budget` | The same for tool-loop steps. Default 1536. The loop lane and `verify` steps have no cutoff. |
| `loop_thinking` | `auto` (default), `on` or `off`: when to ask the server to skip thinking on loop and `verify` steps. `auto` asks after the first runaway. |
| `check` | With `files`: a command to run after the edits are written, like `npm test`. Exit 0 is a pass. A plain `node ...` command (no pipes, variables, unquoted globs or other shell syntax) runs directly with the server's own Node, without a shell. |
| `cwd` | Folder the check runs in. See [Where the check runs](#where-the-check-runs). |
| `loop` | With `check`: switch to the tool loop after a missed first attempt. Default `true`. `false` retries whole replies instead; see [Retries without the loop](#retries-without-the-loop). |
| `parallel` | With `check`: one-shot attempts to send at once. Default 1, at most 6. See [More one-shot attempts](#more-one-shot-attempts). |
| `loop_lane` | With `check`: race a tool-loop lane against the one-shot attempts from the start. Default `true`. |
| `max_steps` | With `check`: tool-loop steps. Default 30, at most 40. |
| `verify` | With `check`: once the check passes, the model tests the spec rules the check misses and fixes real failures. Default `false`. See [Verify](#verify). |
| `max_attempts` | With `check` and `loop: false`: tries. Default 3, at most 5. |
| `check_timeout_s` | Seconds before the check, and everything it started, is stopped. Default 300, at most 3600. Slow suites like PHPUnit or a full pytest run may need more. |
| `temperature` | Temperature for the first attempt. Qwen models default to 0.6 with Qwen's recommended thinking-mode sampling (`top_p` 0.95, `top_k` 20, `min_p` 0, `presence_penalty` 1.0). Other models get the server's defaults. |
| `retry_temperature_step` | With `check` and `loop: false`: added to the temperature on each retry, capped at 0.8. Default 0.1; 0 keeps it flat. |
| `log_file` | Absolute path. Every reply, apply error, check output and tool-loop step is appended here, for working out why a call missed. |

## How edits are applied

With `files`, the model replies with one block per file: the full contents of a new file, or search/replace edits for an existing one. A small change to a big file costs a few lines, not a rewrite.

Nothing is written until every block checks out. If a block names a file that isn't in `files`, edits a file that doesn't exist, or has search text that is missing or matches more than one place, nothing is written and the error lists every problem, so Claude can retry with a sharper prompt.

Search text still matches when it differs from the file in:

- indentation, trailing spaces or runs of whitespace
- `12: ` line-number prefixes copied from `read_file` output (they're stripped from the replacement too)
- as a last resort, curly quotes, long dashes and odd spaces where the file has plain ones

The result says which edits matched loosely. A loose match never counts if it fits more than one place.

A search that misses comes back with a hint: either the replacement is already in the file (so the edit may already be applied), or the closest lines in the file, numbered.

A last block missing its `=== END FILE ===` line is accepted. Files with Windows line endings keep them.

A written file whose final content is byte-identical to one of the attached `context_files` (a single trailing newline is ignored) gets an `(identical to <path>)` note on its summary line, so a copy made from context is visible in the result.

## Checked calls

With `check`, two lanes start at once, each in its own copy of the working folder:

- **One-shot:** one request with every file attached, at temperature 0.6 with `think_budget` (4,096 tokens by default). The reply is applied and checked as soon as it arrives.
- **Loop lane:** the [tool loop](#the-tool-loop), with no thinking cutoff, up to `max_steps` steps of up to 16,384 output tokens each.

The first lane to pass wins and the other is cancelled. The winning edits are written to your real files and checked once more. If neither passes, your files are left as they were.

The check runs on your machine, in your shell, like any command Claude runs. Claude picks it, so it's the same trust as Claude's own Bash calls. Keep it fast and focused: the tests for the files in scope, not the whole suite.

### Where the check runs

Unless you pass `cwd`, the check runs in the project root: the nearest folder above `files` with a project marker (`.git`, `pyproject.toml`, `setup.py`, `setup.cfg`, `package.json`, `composer.json`, `go.mod`, `Cargo.toml`, `Gemfile`, `pom.xml`, `build.gradle` or `Makefile`). It never picks your home folder, and never goes above the current folder when the files are inside it. With no marker, it uses the current folder if the files are in it, otherwise the files' common folder. The first lines of the log say which folder it picked and why.

### More one-shot attempts

`parallel: n` sends n one-shot attempts at once, each with a different thinking budget:

| Attempt | Temperature | Thinking budget |
|---|---|---|
| 1 and 4 | 0.6 | `think_budget` (4,096 by default) |
| 2 and 5 | 0.3 | 3 x `think_budget` |
| 3 and 6 | 0.8 | 5 x `think_budget` (20,480 by default) |

Each attempt's output limit is its budget plus `max_tokens`, at most 32,768.

An attempt cut off at its budget before writing anything is sent again with its analysis so far, an order to write its edits, and double the base budget (8,192, then 16,384 by default, with the output limit raised to leave 8,192 tokens for writing). Cut off a third time, it's dropped as out of thinking budget. An attempt that spends its whole output on thinking is dropped right away, with no retry.

### Without the loop lane

`loop_lane: false` (`--no-loop-lane` on the CLI) runs the one-shot attempts first. If none passes, your files get the attempt with the fewest failing tests (the longer thinker wins a tie), and the tool loop starts from there. Its first step gets a thinking budget close to what the finished attempts used, plus room to write, and keeps it until a step makes an edit; a step that only reads doesn't use it up. In this order, once every other attempt has missed, the last one still thinking is cut off and told to write its edits now.

### Working copies

Copies skip `.git`, link `node_modules` instead of copying it, and are deleted afterwards. If the folder has over 5,000 files or 200 MB, contains a linked folder or a broken link, or `files` are outside `cwd`, the call makes a single attempt instead. Tokens from cancelled attempts still count, estimated from what had streamed.

A check in a copy has to test the copy. A Python package installed in editable mode would otherwise be imported from your real tree, and every attempt would be checked against the original code. So checks in a copy run with the copy's `src/` (if it has one) and its root at the front of `PYTHONPATH`.

Before the first check, a quick probe (10 seconds at most) looks for anything that would still run your real files:

- It asks Python where each package holding a task file is imported from. It uses the check's interpreter if the command starts with one, otherwise a `.venv` or `venv` in the tree, the active virtualenv, or `python3`. It's skipped when no task file is in a Python package or module.
- It looks for packages in the tree's top-level `node_modules` that link back into the tree (workspaces, `npm link`) and hold a task file.

Either finding is a warning. The probe can't see inside a check that builds its own environment (tox, nox, `uv run`, a container).

### When the check can't run

A broken check stops the call, instead of sending the model off to fix your environment.

- Before anything is sent, the check's program must exist. That's its first word, after any `VAR=value` settings; shell builtins are skipped. A path like `.venv/bin/python` is looked up from `cwd`, a bare name on `PATH`.
- During the run, if the check's own program fails to start (exit 126 or 127, or "command not found", "No such file or directory" and the like naming that program), every attempt stops at once with `the check command could not run from <cwd>: <first line>; fix the check or pass cwd`. That's exit 2 on the CLI and an error over MCP. Files are restored as usual.

A program that is itself in `files` is exempt, since the model may have broken it.

### When the check never passes

The result tries to say why:

- If every check run failed with the same output (ignoring copy paths, timings and object addresses), it warns that the check setup may be wrong rather than the code.
- If an attempt ran out of thinking budget before writing anything, it says so. That's the budget, not a wrong answer.

These show up as `warning:` lines in the result and the log, and as `warnings` in the CLI's JSON line. A loop that used up its steps, or a check that timed out, adds a `note:` line naming the setting to raise.

## The tool loop

The loop uses the API's native tool calling, streamed. The model gets five tools:

- `read_file`: read a file in `cwd` (or an attached file), with line numbers.
- `edit`: one search/replace in a file listed in `files`, matched the same way as [above](#how-edits-are-applied). The system prompt lists those files up front, and an edit to any other file is refused.
- `run_check`: run the check and get its output. Output over 4,000 characters is cut to its first 1,500 and last 2,500, and the full output is saved to a temp file named in the result (`[full output: <path>, N lines; read_file it with offset]`) that `read_file` can open until the loop ends.
- `run_node`: run a JavaScript snippet as an ES module, in `cwd`, with the same Node that runs the server, no shell, a 30-second timeout and output cut the same way. The model uses it to call the code and see what it really returns. It's sandboxed; see below.
- `done`: accepted only when the check passes with the latest edits.

Several `read_file` and `run_node` calls in one reply run at the same time; edits, checks and `done` run in order. The loop runs until `done` is accepted or `max_steps` runs out.

To keep the history small, older tool outputs are trimmed in batches, so the server's cached prompt prefix isn't broken on every step. Each reply's `reasoning_content` goes back with its turn, so the model keeps its earlier analysis; old turns lose it when trimmed. This needs a server that accepts the field (vLLM does).

If a loop request is too big for the model's context window (the gateway answers 400 `context_length_exceeded`), the history is cut hard (older tool results trimmed, all `reasoning_content` dropped, the latest tool result kept) and sent once more. If it still doesn't fit, the call stops with an error. A one-shot request that's too big stops right away with a usage error (CLI exit 2) suggesting fewer or smaller `context_files`, fewer `files`, or a smaller task.

If the check never passes, every file is put back byte for byte and new files are deleted. The result says which attempt or step passed, the lines added and removed, and the tokens used.

### The `run_node` sandbox

`run_node` uses Node's permission model, so it needs Node 22 or newer (`--permission`, or `--experimental-permission` before 22.13).

A snippet can read the working folder, the attached `context_files`, the original tree when it runs in a copy, and any `node_modules` folders above those (a monorepo's hoisted packages). It can't write, create, delete or link any file anywhere, and can't start child processes, workers or addons. A snippet the sandbox stops gets these rules back with its output.

Only `edit` changes files, and only the ones in `files`. This is on purpose: in one real run a model used `run_node` to fake a virtualenv and a `sitecustomize.py` in the user's project to get a broken check to pass.

## Verify

With `verify`, once the check passes the model gets up to 8 more tool-loop steps to test what the check doesn't. It rereads the task and picks the rules the tests skip: edge cases, invalid input, exact error messages and values, every case the spec lists. Then it tests them with `run_node`, importing the module and asserting many cases in one snippet with `node:assert/strict`, printing each failure with its input, expected and actual value.

For each failure it rereads the spec. If its own assert contradicts the spec, the assert is wrong: it fixes the assert and runs it again. It changes the code only when the code breaks a rule the spec states, sends every edit the fix needs in one reply, and runs the check in that same reply. When its asserts pass, it calls `done`.

Two guards keep it on track: a `done` before any `run_node` test is refused once, with an order to test the spec first, and on the second-to-last step the model is told to call `done`.

It carries on from the winning conversation rather than starting fresh: the loop lane's, if that won, which keeps its analysis and the cached prompt; otherwise the winning one-shot attempt's. Verify steps have no thinking cutoff and use the loop lane's 16,384-token output limit.

The result says one of:

- `verify: passed`: the self-check found nothing to fix.
- `verify: fixed`: it made N edits and the check still passes.
- `verify: incomplete`: it ran out of steps. Its edits are kept if the check still passes, and undone if not, putting the files back to how they were when the check first passed.

An incomplete self-check is still a success: `ok` is true, the files pass the check, and the CLI exits 0. The JSON line and `structuredContent` carry `"verified": true` when the self-check finished and `"verified": false` when it ran out of steps.

## Thinking limits

Qwen can think for a very long time before writing anything. Two limits, enforced on the client side, keep that in check:

- **Budget cut-off:** a reply still thinking past its budget with nothing written (`think_budget` for the first reply, `loop_think_budget` for loop steps) is stopped and asked again, with its analysis so far and an order to stop analysing and write the edits or call a tool.
- **Runaway:** a reply that used its whole output limit on thinking (finish `length`, or finish `stop` with no edits and thinking over 90% of the limit) is retried the same way.

A reply gets at most two of these retries, each with double the last thinking budget (up to 16,384 tokens). They don't count as attempts. Retries also send `chat_template_kwargs: {"enable_thinking": false}`. WarriorGPT accepts the field but ignores it for now; a server that rejects it is noticed once and not sent it again.

The other cases:

- **Parallel one-shot attempts** get up to two reissues after a budget cut-off, and are dropped after a runaway (see [More one-shot attempts](#more-one-shot-attempts)).
- **In the tool loop** (the loop lane and `verify` included), runaway steps don't use up steps, up to six per loop. Each budget cut-off in a row doubles the next step's thinking budget, up to the step's output limit minus 1,024 tokens to write the call, until a step calls a tool. A step cut off at the output limit gets its analysis back with the nudge, like a budget cut-off.

## Retries without the loop

With `loop: false`, the server writes the model's edits and runs the check. If it fails, the output goes back to the model (the first 1,500 and last 2,500 characters of a long one, so the first traceback is kept) with a request to fix it.

The edits stay in place between tries, as an agent's would. Each retry shows the model every file as it is now and asks for edits against that, so it fixes what broke instead of redoing the whole change. Only the latest reply stays in the conversation. A reply that can't be applied (missing search text, a file outside `files`) or is cut off at `max_tokens` also counts as a failed try, and its error goes back to the model.

If no try passes, every file is put back byte for byte and new files are deleted, so a failed call leaves the tree as it found it. The result says which try passed, the lines added and removed, and the tokens used. Each try is logged to `usage.jsonl` with an `attempt` field.

## The `warriorgpt-ask` CLI

The same call from a shell:

```sh
warriorgpt-ask --prompt-file brief.md --files src/a.js --files test/a.test.js \
  --context src/util.js --check "npm test" --cwd .
```

Flags: `--prompt` or `--prompt-file`, `--files` and `--context` (repeat or comma-separate), `--check`, `--cwd`, `--parallel`, `--no-loop-lane`, `--max-steps`, `--verify`, `--no-loop`, `--max-attempts`, `--check-timeout`, `--keep-failed`, `--log`, `--output-file`, `--diff`, `--model`, `--system-file`, `--max-tokens`, `--loop-max-tokens`, `--think-budget`, `--loop-think-budget`, `--loop-thinking`, `--max-concurrency`, `--json`. Relative paths resolve against the current folder.

It prints the result, then one JSON line:

```
{ok, attempts, steps?, verified?, files, tokens, warnings?, kept?, ms}
```

- `steps`: only when the tool loop ran.
- `verified`: only with `--verify`; true when the self-check finished, false when it ran out of steps.
- `warnings`: only when there are some (see [When the check never passes](#when-the-check-never-passes)).
- `kept`: only with `--keep-failed` on exit 4 (below).

| Exit | Meaning |
|---|---|
| 0 | Passed, or no check. |
| 1 | The reply couldn't be applied (no check). |
| 2 | Usage error, including a check that can't run from `cwd`. |
| 3 | WarriorGPT unreachable or returned an error. |
| 4 | The check never passed, and every file was restored. |

On exit 4 the JSON line carries `"fallback": "opencode"`, and the MCP tool returns an error with `structuredContent: {ok: false, fallback: "opencode", attempts, steps}`. The task needs an agent that can run the code and read around it. A `start_warriorgpt_job` hands it to an OpenCode worker by itself (see [OpenCode jobs](jobs.md#opencode-jobs)). After a plain `ask_warriorgpt` call or the CLI, use `start_opencode_job` or `warriorgpt-delegate` instead of retrying the same call.

`--keep-failed <dir>` saves the closest attempt before the files are restored. The closest is picked from the loop lane's copy, the best one-shot attempt and the real tree (after `--no-loop` retries or an in-tree tool loop), by fewest failing tests. Its versions of the `--files` paths go under `<dir>` (relative to the project root), with a `CLOSEST.md` giving their source, failing-test count, check command and last check output. The JSON line then carries `"kept": "<dir>"`.
