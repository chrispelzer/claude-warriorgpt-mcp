#!/usr/bin/env node
// Wait for WarriorGPT jobs without polling: watch the job state files (docs/jobs.md, "Job state files")
// and exit when the named jobs end, so a background shell gets one notification instead of a poll per minute.
// Exit codes: 0 every job done, 1 a job failed, was cancelled, is missing or is orphaned, 2 timed out, 64 bad usage.

import { readFileSync, realpathSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { STATE_DIR } from '../lib/common.mjs';

const HELP = `Usage: warriorgpt-wait [--timeout <minutes>] [--interval <seconds>] <job_id>...

Reads the job state files (WARRIORGPT_JOBS_DIR, or jobs/ in the state directory) and waits until every
named job is done, failed or cancelled, printing one line per job as it settles. Run it in the background
(Claude Code: Bash with run_in_background) instead of polling get_warriorgpt_job_status: it exits when
the last job ends, so you get one notification. It gives up when a job's server process is gone or after
--timeout, so it never holds a shell.

  --timeout <minutes>   give up after this long (default 60)
  --interval <seconds>  how often to look (default 10, minimum 1)

Exit codes: 0 every job done; 1 a job failed, was cancelled, is missing (no state file) or is orphaned
(queued or running, but its server process is gone on this host); 2 timed out; 64 bad usage, or
WARRIORGPT_JOBS_DIR=off (no state files to read).`;

class UsageError extends Error {}

const sleepDefault = (ms) => new Promise((done) => setTimeout(done, ms));

// kill(pid, 0) only probes: ESRCH means the pid is gone, EPERM means it exists but is not ours (alive).
const aliveDefault = (pid) => {
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return err.code !== 'ESRCH';
    }
};

const FINISHED = new Set(['done', 'failed', 'cancelled']);

// Waits until every id is settled and returns the exit code: 0 all done, 1 any other settle, 2 timeout.
// now, sleep and alive are injectable so tests can fake the clock and pid liveness.
export async function waitForJobs(ids, opts = {}) {
    const { dir, timeoutMs, intervalMs, now = Date.now, sleep = sleepDefault, alive = aliveDefault, log = (line) => console.log(line) } = opts;
    const host = hostname();
    const pending = new Set(ids);
    const lastKnown = {};
    const settled = [];
    const labelOf = (st) => {
        if (st && typeof st.name === 'string' && st.name) {
            return st.name;
        }
        if (st && typeof st.kind === 'string' && st.kind) {
            return st.kind;
        }
        return '';
    };
    // One look at one id: a verdict when it settled this round, else null (unsettled, or unreadable: retry).
    const inspect = (id) => {
        let raw;
        try {
            raw = readFileSync(join(dir, `${id}.json`), 'utf8');
        } catch (err) {
            if (err.code === 'ENOENT') {
                return { state: 'missing', line: `${id}: missing` };
            }
            return null;
        }
        let st;
        try {
            st = JSON.parse(raw);
        } catch {
            return null; // a half-written file; retry next round
        }
        if (typeof st !== 'object' || st === null) {
            return null;
        }
        lastKnown[id] = st;
        const label = labelOf(st);
        const head = `${id}${label ? ` ${label}` : ''}`;
        if (FINISHED.has(st.state)) {
            let line = `${head}: ${st.state}`;
            if (typeof st.exit === 'number') {
                line += ` (exit ${st.exit})`;
            }
            if (st.error) {
                line += `: ${st.error}`;
            }
            return { state: st.state, line };
        }
        // A queued or running job whose server died is stuck; a file from another host is not our business.
        if ((st.state === 'queued' || st.state === 'running') && st.host === host && typeof st.server_pid === 'number' && !alive(st.server_pid)) {
            return { state: 'orphaned', line: `${head}: orphaned: server ${st.server_pid} is gone` };
        }
        return null;
    };
    const deadline = now() + timeoutMs;
    while (pending.size > 0) {
        for (const id of [...pending]) {
            const v = inspect(id);
            if (!v) {
                continue;
            }
            pending.delete(id);
            settled.push(v.state);
            log(v.line);
        }
        if (pending.size === 0) {
            break;
        }
        const left = deadline - now();
        if (left <= 0) {
            break;
        }
        await sleep(Math.min(intervalMs, left));
    }
    if (pending.size > 0) {
        const mins = timeoutMs / 60000;
        for (const id of pending) {
            const st = lastKnown[id];
            const label = labelOf(st);
            const head = `${id}${label ? ` ${label}` : ''}`;
            log(`${head}: still ${st?.state ?? 'unknown'} after ${mins} min`);
        }
        return 2;
    }
    return settled.every((s) => s === 'done') ? 0 : 1;
}

async function main() {
    let values;
    let positionals;
    try {
        ({ values, positionals } = parseArgs({
            options: {
                timeout: { type: 'string' },
                interval: { type: 'string' },
                help: { type: 'boolean', short: 'h' },
            },
            allowPositionals: true,
        }));
    } catch (err) {
        throw new UsageError(err.message);
    }
    if (values.help) {
        console.log(HELP);
        return 0;
    }
    if (positionals.length === 0) {
        throw new UsageError('at least one <job_id> is required (see --help).');
    }
    const timeoutMin = values.timeout !== undefined ? Number(values.timeout) : 60;
    if (!Number.isFinite(timeoutMin) || timeoutMin <= 0) {
        throw new UsageError(`--timeout must be a positive number of minutes (got ${values.timeout}).`);
    }
    const intervalS = values.interval !== undefined ? Number(values.interval) : 10;
    if (!Number.isFinite(intervalS) || intervalS < 1) {
        throw new UsageError(`--interval must be a number of seconds of at least 1 (got ${values.interval}).`);
    }
    const d = process.env.WARRIORGPT_JOBS_DIR;
    if (d === 'off') {
        throw new UsageError('job state files are off (WARRIORGPT_JOBS_DIR=off), so there is nothing to wait on.');
    }
    const dir = d ? resolve(d) : join(STATE_DIR, 'jobs');
    return waitForJobs(positionals, { dir, timeoutMs: timeoutMin * 60000, intervalMs: intervalS * 1000 });
}

let isMain = false;
if (process.argv[1]) {
    try {
        isMain = realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
    } catch {
        isMain = false;
    }
}
if (isMain) {
    main().then((code) => {
        process.exitCode = code;
    }, (err) => {
        process.exitCode = err instanceof UsageError ? 64 : 1;
        console.error(`warriorgpt-wait: ${err.message}`);
    });
}
