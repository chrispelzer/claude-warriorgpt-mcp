// warriorgpt-wait: settle detection, line order, timeout and the CLI, with a fake clock and pid liveness.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { waitForJobs } from '../bin/warriorgpt-wait.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const WAIT = resolve(here, '../bin/warriorgpt-wait.mjs');

let dir;
beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'warriorgpt-wait-test-'));
});

// A clock that only moves when sleep is called, so no test waits for real.
function fakeTime() {
    let t = 0;
    return {
        now: () => t,
        advance: (ms) => { t += ms; },
        sleep: async (ms) => { t += ms; },
    };
}

const writeState = (id, st) => writeFileSync(join(dir, `${id}.json`), JSON.stringify({
    id, kind: 'ask', name: null, state: 'running', server_pid: 4242, host: hostname(),
    exit: null, ok: null, error: null, ...st,
}));

// The default pid 4242 is alive; tests that need a dead server pass their own alive.
const opts = (time, extra = {}) => ({
    dir, timeoutMs: 600000, intervalMs: 1000,
    now: time.now, sleep: time.sleep, alive: (pid) => pid === 4242,
    ...extra,
});

test('wait: a done job settles at once and exits 0 with its line', async () => {
    const time = fakeTime();
    writeState('wgpt-a', { state: 'done', name: 'fix-login', exit: 0, ok: true });
    const lines = [];
    const code = await waitForJobs(['wgpt-a'], opts(time, { log: (l) => lines.push(l) }));
    assert.equal(code, 0);
    assert.deepEqual(lines, ['wgpt-a fix-login: done (exit 0)']);
});

test('wait: a failed job with exit and error exits 1', async () => {
    const time = fakeTime();
    writeState('wgpt-b', { state: 'failed', name: 'fix-login', exit: 1, error: 'check failed' });
    const lines = [];
    const code = await waitForJobs(['wgpt-b'], opts(time, { log: (l) => lines.push(l) }));
    assert.equal(code, 1);
    assert.deepEqual(lines, ['wgpt-b fix-login: failed (exit 1): check failed']);
});

test('wait: a missing state file settles as missing and exits 1', async () => {
    const time = fakeTime();
    const lines = [];
    const code = await waitForJobs(['wgpt-gone'], opts(time, { log: (l) => lines.push(l) }));
    assert.equal(code, 1);
    assert.deepEqual(lines, ['wgpt-gone: missing']);
});

test('wait: a running job whose server pid is dead settles as orphaned and exits 1', async () => {
    const time = fakeTime();
    writeState('wgpt-c', { state: 'running', name: 'fix-login', server_pid: 99999 });
    const lines = [];
    const code = await waitForJobs(['wgpt-c'], opts(time, { alive: () => false, log: (l) => lines.push(l) }));
    assert.equal(code, 1);
    assert.deepEqual(lines, ['wgpt-c fix-login: orphaned: server 99999 is gone']);
});

test('wait: a running job from another host is never orphaned and times out with 2', async () => {
    const time = fakeTime();
    writeState('wgpt-d', { state: 'running', name: 'fix-login', host: 'other-host', server_pid: 99999 });
    const lines = [];
    const code = await waitForJobs(['wgpt-d'],
        opts(time, { timeoutMs: 300000, intervalMs: 60000, alive: () => false, log: (l) => lines.push(l) }));
    assert.equal(code, 2);
    assert.deepEqual(lines, ['wgpt-d fix-login: still running after 5 min']);
});

test('wait: two ids that settle in different rounds print in settle order', async () => {
    const time = fakeTime();
    writeState('wgpt-first', { state: 'done', name: 'a', exit: 0 });
    writeState('wgpt-second', { state: 'running', name: 'b', server_pid: 4242 });
    const lines = [];
    const sleep = async (ms) => {
        time.advance(ms);
        writeState('wgpt-second', { state: 'done', name: 'b', exit: 0 }); // it finishes while we wait
    };
    const code = await waitForJobs(['wgpt-second', 'wgpt-first'], opts(time, { sleep, log: (l) => lines.push(l) }));
    assert.equal(code, 0);
    assert.deepEqual(lines, ['wgpt-first a: done (exit 0)', 'wgpt-second b: done (exit 0)']);
});

test('wait: a malformed state file is ignored and retried, then the valid file settles', async () => {
    const time = fakeTime();
    writeFileSync(join(dir, 'wgpt-e.json'), '{ "state": "ru'); // a read that caught the rename half done
    const lines = [];
    const sleep = async (ms) => {
        time.advance(ms);
        writeState('wgpt-e', { state: 'done', name: 'c', exit: 0 });
    };
    const code = await waitForJobs(['wgpt-e'], opts(time, { sleep, log: (l) => lines.push(l) }));
    assert.equal(code, 0);
    assert.deepEqual(lines, ['wgpt-e c: done (exit 0)']);
});

test('cli: a done job in WARRIORGPT_JOBS_DIR exits 0 with its line', () => {
    const jobs = join(dir, 'jobs');
    mkdirSync(jobs, { recursive: true });
    writeFileSync(join(jobs, 'wgpt-cli.json'), JSON.stringify({
        id: 'wgpt-cli', kind: 'opencode', name: 'add-flag', state: 'done',
        server_pid: process.pid, host: hostname(), exit: 0, ok: true, error: null,
    }));
    const res = spawnSync(process.execPath, [WAIT, 'wgpt-cli'],
        { encoding: 'utf8', env: { ...process.env, WARRIORGPT_JOBS_DIR: jobs } });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /wgpt-cli add-flag: done \(exit 0\)/);
});

test('cli: no job ids is bad usage, exit 64', () => {
    const res = spawnSync(process.execPath, [WAIT],
        { encoding: 'utf8', env: { ...process.env, WARRIORGPT_JOBS_DIR: dir } });
    assert.equal(res.status, 64);
    assert.match(res.stderr, /job_id/);
});

test('cli: WARRIORGPT_JOBS_DIR=off refuses with exit 64', () => {
    const res = spawnSync(process.execPath, [WAIT, 'wgpt-x'],
        { encoding: 'utf8', env: { ...process.env, WARRIORGPT_JOBS_DIR: 'off' } });
    assert.equal(res.status, 64);
    assert.match(res.stderr, /off/);
});

test('cli: running through a symlink (npm bin) still works', () => {
    const linkDir = mkdtempSync(join(tmpdir(), 'warriorgpt-wait-link-'));
    const link = join(linkDir, 'warriorgpt-wait');
    symlinkSync(WAIT, link);
    const jobs = join(dir, 'jobs');
    mkdirSync(jobs, { recursive: true });
    writeFileSync(join(jobs, 'wgpt-link.json'), JSON.stringify({
        id: 'wgpt-link', kind: 'opencode', name: 'add-flag', state: 'done',
        server_pid: process.pid, host: hostname(), exit: 0, ok: true, error: null,
    }));
    const res = spawnSync(process.execPath, [link, 'wgpt-link'],
        { encoding: 'utf8', env: { ...process.env, WARRIORGPT_JOBS_DIR: jobs } });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /wgpt-link add-flag: done \(exit 0\)/);
});
