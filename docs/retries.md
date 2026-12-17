# Retries and the request limit

## The request limit

The gateway lets each API key have 6 requests in flight, and answers the rest with 429 and a `Retry-After` header. A checked job sends `parallel` one-shot attempts plus the loop lane, so two jobs at once could go over.

So every request the server or the CLI sends takes a slot from one limit, 6 by default. It's shared by every job in the process, and through lock files by every `warriorgpt-mcp` and `warriorgpt-ask` on the machine that uses the same key. The lock files are in `slots-<key hash>` in the state directory.

A slot left behind by a process that crashed is taken over once its pid is gone, or once the file has gone untouched for two minutes. A live holder touches it every 30 s.

Set the limit with `WARRIORGPT_MAX_CONCURRENCY` or `--max-concurrency <n>` (on the CLI, or at registration: `claude mcp add ... -- warriorgpt-mcp --max-concurrency 4`). 0 turns it off.

A request waiting for a slot simply waits. Lower the limit if you also use the key from somewhere else.

## Retries

| When | Retries |
|---|---|
| The gateway answers 429 for a busy key, or 502 or 503 (`upstream_error`, `upstream_unavailable`) | Up to 5 |
| The gateway answers 504 (`upstream_timeout`) | At most 2 |
| The gateway answers 500 (`internal_error`) | At most 1 |
| The gateway answers 502 `upstream_unreachable`: the connection to the model server was reset before it answered | At most 2 |
| No response headers within 180 s, or no data on the stream for 120 s (see below) | At most 2 (shares the 504 cap) |
| The connection fails (`fetch failed`, `ECONNRESET`, `ECONNREFUSED`, `socket hang up`, `terminated`), before or during the reply | Up to 5 |
| The stream is cut short (see below) | Up to 5 |

"Up to 5" is `WARRIORGPT_MAX_RETRIES`.

The header timeout is `WARRIORGPT_HEADER_TIMEOUT_MS`. It must stay above the gateway's own 30 s wait for a free slot plus the time a long prompt takes to start. The idle timeout is `WARRIORGPT_IDLE_TIMEOUT_MS`, reset on every chunk. There's no limit on how long a stream may run in total.

Requests are stateless, so a retry after a dropped connection starts over.

A stream counts as cut short on the gateway's `upstream_stream_incomplete` error event, when it closes without a finish reason, or when its finish reason is anything but `stop`, `length` or `tool_calls` (for example `incomplete`). Nothing from a cut reply is used.

A request fails at once when:

- the gateway answers a quota 429 (`quota_exceeded`)
- the wait is over 60 s
- the error is a certificate error

For 502 `upstream_unreachable`: a reset that a network filter triggers on the request's content fails the same way every time. When these retries run out, the error adds: "the same request was reset every time; if the prompt or files contain text a network filter may block (e.g. a PHP shell_exec call), that is the likely cause".

The hint names the function without its parenthesis on purpose: the call form itself trips such a filter, so these docs and `lib/retry.mjs` couldn't be sent to the model when they quoted it. Other 502s and 503s keep the normal cap.

A server's `x-should-retry` header, `true` or `false`, overrides all of this.

The wait is the server's `retry-after-ms` or `Retry-After`, or the backoff, whichever is longer. `Retry-After` can be seconds (fractions too) or an HTTP date. The backoff starts at 1 s and doubles, up to 30 s, with jitter.

Each retry is logged to `log_file`, to stderr, and to a job's log, for example `--- WarriorGPT: 429 concurrency_limit_exceeded: Too many concurrent requests for this API key (limit 6). ...; retry 1 of 5 in 5.0 s`. When the retries run out, the error carries the server's message and says how many tries it took.

A slot is released while a request waits to retry.
